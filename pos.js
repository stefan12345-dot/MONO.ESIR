(() => {
  const $ = (id) => document.getElementById(id);
  // Font Awesome ikone koriste se kroz celu aplikaciju; moraju biti definisane pre init/decorate.
  const icon = (name) => '<i class="fa-solid fa-' + String(name).replace(/[^a-z0-9-]/gi, '') + '" aria-hidden="true"></i>';
  const nav = {
    "/pocetna/": "house",
    "/kasa/": "cash-register",
    "/artikli/": "boxes-stacked",
    "/izdati-racuni/": "receipt",
    "/izvestaji/": "chart-column",
    "/podesavanja/": "gear",
    "/firma/": "building",
    "/administracija/": "users"
  };
  const keys = { products: "mono_products_", carts: "mono_carts_", completed: "mono_completed_" };
  let username = "";
  let currentUser = null;
  function read(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; } }
  function write(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  function userKey() { return encodeURIComponent(currentUser?.storageKey || username || "guest"); }
  function getProducts() { return read(keys.products + userKey(), []); }
  function saveProducts(v) { track("products", getProducts(), v, p => p.id); write(keys.products + userKey(), v); flush(); }
  // Turso je glavno mesto čuvanja; localStorage je kopija, a neposlate izmene čekaju u "pending".
  const receiptId = r => [r.cart.id, r.cart.promet, r.cart.racun || "Prodaja", r.number].join("|");
  const getReceipts = () => read(keys.completed + userKey(), []);
  const companyKey = () => "mono_company_" + userKey(), pendingKey = () => "mono_pending_" + userKey();
  const stamp = del => ({ del, t: Date.now() + Math.random() });
  function track(kind, before, after, idOf) {
    const pending = read(pendingKey(), {}), old = new Map(before.map(x => [idOf(x), JSON.stringify(x)]));
    after.forEach(x => { if (old.get(idOf(x)) !== JSON.stringify(x)) pending[kind + ":" + idOf(x)] = stamp(false); old.delete(idOf(x)); });
    old.forEach((_, id) => { pending[kind + ":" + id] = stamp(true); });
    write(pendingKey(), pending);
  }
  function saveReceipts(v) { track("receipts", getReceipts(), v, receiptId); write(keys.completed + userKey(), v); flush(); }
  function saveCompany(v) { write(companyKey(), v); const p = read(pendingKey(), {}); p["company:"] = stamp(false); write(pendingKey(), p); return flush(); }
  const local = { products: [getProducts, p => p.id], receipts: [getReceipts, receiptId] };
  let queue = Promise.resolve();
  function flush() { return queue = queue.then(send).catch(() => {}); }
  async function send() {
    for (const [key, mark] of Object.entries(read(pendingKey(), {}))) {
      const cut = key.indexOf(":"), kind = key.slice(0, cut), id = key.slice(cut + 1);
      const item = kind === "company" ? read(companyKey(), {}) : local[kind][0]().find(x => local[kind][1](x) === id);
      if (!mark.del && !item) continue;
      const res = await fetch("/api/data/" + kind, { method: mark.del ? "DELETE" : "PUT", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(12000), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, item }) });
      if (!res.ok) continue;
      const now = read(pendingKey(), {});
      if (now[key]?.t === mark.t) { delete now[key]; write(pendingKey(), now); }
    }
  }
  async function sync() {
    const flag = "mono_synced_" + userKey();
    if (!localStorage.getItem(flag)) {
      // prvi put: prebaci ono što je već sačuvano u ovom pregledaču
      track("products", [], getProducts(), p => p.id);
      track("receipts", [], getReceipts(), receiptId);
      if (localStorage.getItem(companyKey())) saveCompany(read(companyKey(), {}));
      localStorage.setItem(flag, "1");
    }
    await flush();
    const res = await fetch("/api/data", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error("Preuzimanje artikala nije uspelo (HTTP " + res.status + ").");
    const data = await res.json(), pending = read(pendingKey(), {});
    if (!Array.isArray(data.products) || !Array.isArray(data.receipts)) throw new Error("Baza je vratila neispravan odgovor.");
    for (const [kind, key] of [["products", keys.products], ["receipts", keys.completed]]) {
      const [get, idOf] = local[kind], merged = new Map(data[kind].map(x => [idOf(x), x])), mine = new Map(get().map(x => [idOf(x), x]));
      for (const [name, mark] of Object.entries(pending)) {
        if (!name.startsWith(kind + ":")) continue;
        const id = name.slice(kind.length + 1);
        if (mark.del) merged.delete(id); else if (mine.has(id)) merged.set(id, mine.get(id));
      }
      write(key + userKey(), [...merged.values()]);
    }
    if (data.company && !pending["company:"]) write(companyKey(), data.company);
  }
  function getCarts() { return read(keys.carts + userKey(), {}); }
  function saveCarts(v) { write(keys.carts + userKey(), v); }
  function getCart(id) { return getCarts()[id] || null; }
  function saveCart(cart) { const all=getCarts(); all[cart.id]=cart; saveCarts(all); }
  let taxInfoPromise;
  async function loadTaxLabels() {
    if (!taxInfoPromise) taxInfoPromise = (async () => {
      const response = await fetch("/api/fiskal/status", { credentials: "same-origin", cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Nije moguće preuzeti poreske oznake.");
      const normalize = (rows) => (Array.isArray(rows) ? rows : []).map(row => ({
        label: String(row.oznaka || row.label || row.name || "").trim(),
        rate: row.stopa ?? row.rate ?? null,
        category: String(row.kategorija || row.category || "").trim()
      })).filter(row => row.label);
      const actual = normalize(data.oznake);
      const sample = actual.length ? [] : normalize(data.primer?.oznake);
      return { labels: actual.length ? actual : sample, isExample: actual.length === 0 && sample.length > 0, status: data };
    })().catch(error => { taxInfoPromise = null; throw error; });
    return taxInfoPromise;
  }
  function fillTaxSelect(select, info, selected = "") {
    select.innerHTML = '<option value="">Učitavanje oznaka...</option>';
    select.disabled = true;
    if (!info.labels.length) {
      select.innerHTML = '<option value="">Nema dostupnih poreskih oznaka</option>';
      return;
    }
    select.innerHTML = '<option value="">Izaberite poresku oznaku</option>' + info.labels.map(item => {
      const rate = item.rate === null || item.rate === undefined ? "" : " · " + String(item.rate).replace(".", ",") + "%";
      const category = item.category ? " — " + item.category : "";
      return '<option value="' + escapeHtml(item.label) + '">' + escapeHtml(item.label + rate + category + (info.isExample ? " (PROBNO)" : "")) + '</option>';
    }).join("");
    if (selected && !info.labels.some(item => item.label === selected)) {
      select.insertAdjacentHTML("beforeend", '<option value="' + escapeHtml(selected) + '">' + escapeHtml(selected + " — nije dostupna u trenutnom statusu") + '</option>');
    }
    select.value = selected;
    select.disabled = false;
  }
  function money(n) { return (Number(n)||0).toLocaleString("sr-RS",{minimumFractionDigits:2,maximumFractionDigits:2})+" RSD"; }
  function escapeHtml(s) { return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
  let receiptSettings={template:"obican",header:"",footer:"",paperWidth:80};
  async function init(active) {
    const res=await fetch("/api/auth/me",{credentials:"same-origin",cache:"no-store"});
    if(res.status===401){location.replace("/");return false;}
    const data=await res.json(); if(!res.ok||!data.user){location.replace("/");return false;}
    username=data.user.username;
    currentUser=data.user;
    if(data.user.mustChange){location.replace("/nova-lozinka/");return false;}
    if(data.user.needsCompany){location.replace("/izbor-firme/");return false;}
    const owner=data.user.role==="owner";
    $("header-name").textContent=(data.user.ownerName||username)+" · "+data.user.companyName;
    const initials=(data.user.ownerName||username).split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0].toUpperCase()).join("");
    $("avatar").textContent=initials;
    $("sidebar-shade").addEventListener("click",closeMenu);
    $("menu-toggle").addEventListener("click",openMenu);
    $("sidebar-close").addEventListener("click",closeMenu);
    $("logout").addEventListener("click",async()=>{await fetch("/api/auth/logout",{method:"POST",credentials:"same-origin"});location.replace("/");});
    $("avatar-file").addEventListener("change",e=>{
      const file=e.target.files?.[0];if(!file)return;
      if(!["image/jpeg","image/png","image/webp"].includes(file.type)||file.size>2*1024*1024){alert("Izaberite JPG, PNG ili WEBP do 2 MB.");return;}
      const reader=new FileReader();reader.onload=()=>{localStorage.setItem("mono_avatar_"+userKey(),reader.result);showAvatar(reader.result);};reader.readAsDataURL(file);
    });
    const menu=document.createElement("div");menu.className="user-menu";menu.hidden=true;
    menu.innerHTML=(owner?'<a href="/administracija/">Administracija</a><a href="/izbor-firme/">Promeni firmu</a>':'')+'<a href="/podesavanja/">Podešavanja</a><button type="button">Odjavi se</button>';
    document.querySelector(".header-right").appendChild(menu);
    $("avatar").title="Nalog";
    $("avatar").addEventListener("click",e=>{e.stopPropagation();menu.hidden=!menu.hidden;});
    document.addEventListener("click",e=>{if(!menu.contains(e.target))menu.hidden=true;});
    menu.querySelector("button").onclick=()=>$("logout").click();
    showAvatar(localStorage.getItem("mono_avatar_"+userKey()));
    document.querySelectorAll("[data-nav]").forEach(a=>{if(a.dataset.nav===active)a.classList.add("active");});
    if(owner)document.querySelector(".nav-list").insertAdjacentHTML("beforeend",'<a href="/administracija/" class="locked-link'+(active==="administracija"?" active":"")+'">'+icon("users")+'<span>Administracija</span></a>');
    decorate();
    // Ova provera ne sme da blokira inicijalizaciju aplikacije i aktiviranje dugmadi.
    // Ako baza trenutno ne odgovara, stranica se ipak pokreće, a API prikazuje konkretnu grešku.
    let locked=false, puSettingsLoaded=false;
    try{
      const r=await fetch("/api/pu/settings",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(5000)});
      if(r.ok){const settings=await r.json();locked=!settings.apiKey;puSettingsLoaded=true;}
      else console.warn("PU podešavanja nisu dostupna (HTTP "+r.status+").");
    }catch(error){console.error("PU podešavanja:",error);}
    if(locked && puSettingsLoaded){
      if(!["podesavanja","firma","administracija"].includes(active)){location.replace("/podesavanja/");return false;}
      document.body.classList.add("locked");
      document.querySelector(".nav-list").insertAdjacentHTML("beforeend",'<a href="/podesavanja/" class="locked-link'+(active==="podesavanja"?" active":"")+'">'+icon("gear")+'<span>Podešavanja</span></a>');
    }
    // istovremeno, da stranica brže bude spremna
    // Ne blokiraj inicijalizaciju stranice čekanjem baze: ranije su sva dugmad ostajala bez događaja ako Turso kasni.
    sync().then(()=>window.dispatchEvent(new CustomEvent("mono:data-synced"))).catch(e=>{
      console.error("Sinhronizacija:",e);
      window.dispatchEvent(new CustomEvent("mono:sync-error",{detail:{message:e.message}}));
    });
    fetch("/api/receipt-settings",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(12000)})
      .then(async r=>{if(r.ok)receiptSettings=await r.json();}).catch(e=>console.warn("Podešavanja računa:",e));
    return true;
  }
  function showAvatar(src){const el=$("avatar");if(src){el.innerHTML="";const img=document.createElement("img");img.src=src;img.alt="Profilna slika";el.appendChild(img);}else{el.textContent=(document.getElementById("header-name").textContent||"?").split(/\s+/).slice(0,2).map(x=>x[0]).join("").toUpperCase();}}
  function openMenu(){$("sidebar").classList.add("show");$("sidebar-shade").classList.add("show");}
  function closeMenu(){$("sidebar").classList.remove("show");$("sidebar-shade").classList.remove("show");}
  document.addEventListener("keydown",e=>{if(e.key==="Escape")closeMenu();});
  // Obavezan tekst: uvek poslednji na računu, nezavisno od podešavanja korisnika.
  const SIGNATURE="=== Ovaj račun je izdat iz Mono ESIR ===";
  function showReceipt(box,invoice){
    const f=invoice.fiscal||{},journal=String(f.zurnal||f.journal||f.additional?.journal||"").trim();
    const qrValue=f.qrKod||f.qrCodeFileUrl||f.qrCodeUrl||"";
    const qr=typeof qrValue==="string"?(qrValue.startsWith("data:image/")||/^https:\/\//i.test(qrValue)?qrValue:(qrValue?"data:image/png;base64,"+qrValue:"")):"";
    const pdf=String(f.invoicePdfUrl||"").trim(),verify=String(f.verificationUrl||f.verifikacija||"").trim();
    const note=String(invoice.note||"").trim(),noteText=note?"Napomena:\n"+note:"";
    box.classList.add("receipt");box.style.display="block";box.hidden=false;
    if(!journal&&!qr&&!pdf){box.textContent="Fiscomm/FiskalAPI nije vratio žurnal, QR kod ni PDF dokument.";return;}
    const look=receiptSettings,extra=(t,c)=>t?'<div class="receipt-extra '+c+'">'+escapeHtml(t)+'</div>':'';
    const lines=journal?journal.split(/\r?\n/):[];
    const cols=Math.max(32,...lines.map(l=>l.length));
    box.innerHTML='<div class="fiscal-paper tpl-'+escapeHtml(look.template)+'" style="--cols:'+cols+'">'+extra(look.header,"top")+(journal?'<pre class="fiscal-original-journal">'+escapeHtml(journal)+'</pre>':'<p class="text-secondary">Originalni tekstualni žurnal nije dostupan. Koristite zvanični PDF dokument ispod.</p>')+(qr?'<div class="fiscal-original-qr"><img alt="QR kod fiskalnog računa" style="width:'+(Number(look.paperWidth)===58?28:38)+'mm" src="'+escapeHtml(qr)+'"></div>':'')+(verify?'<p class="text-center"><a href="'+escapeHtml(verify)+'" target="_blank" rel="noopener">Provera računa na portalu Poreske uprave</a></p>':'')+(pdf?'<p class="text-center"><a href="'+escapeHtml(pdf)+'" target="_blank" rel="noopener">Otvori originalni PDF fiskalnog računa</a></p>':'')+extra(noteText,"note")+extra(look.footer,"bottom")+'<div class="receipt-signature">'+SIGNATURE+'</div></div><div class="receipt-actions no-print"><button class="btn btn-primary" data-a="print">Štampaj</button><button class="btn btn-outline-secondary" data-a="pdf-open" '+(pdf?'':'disabled')+'>Originalni PDF</button><button class="btn btn-outline-secondary" data-a="png">Sačuvaj sliku</button><button class="btn btn-outline-secondary" data-a="pdf">Sačuvaj PDF</button></div>';
    const name="racun-"+String(invoice.number||"fiskalni").replace(/[^\w-]/g,"_");
    async function canvas(){
      const tpl=receiptSettings.template,small=tpl==="kompaktan",size=small?15:18,step=small?19:24,pad=32,S=2;
      const c=document.createElement("canvas"),x=c.getContext("2d"),font=(weight)=>weight+" "+size+'px "Courier New",monospace';
      x.font=font(400);const w=Math.ceil(Math.max(420,...lines.map(l=>x.measureText(l).width)))+pad*2;
      let img=null;if(qr){img=new Image();if(/^https:\/\//i.test(qr))img.crossOrigin="anonymous";img.src=qr;await img.decode();}
      x.font=font(700);const max=Math.max(1,Math.floor((w-pad*2)/x.measureText("0").width));
      const wrap=t=>t?t.split("\n").flatMap(p=>{const out=[];let row="";for(let word of p.split(" ")){if(row&&(row+" "+word).length>max){out.push(row);row="";}while(word.length>max){out.push(word.slice(0,max));word=word.slice(max);}row=row?row+" "+word:word;}out.push(row);return out;}):[];
      const blocks=[];const add=(rows,align,weight=400)=>{if(rows.length)blocks.push({rows,align,weight});};
      add(wrap(look.header),"center",700);add(lines,"journal");
      if(img)blocks.push({img:true});
      add(wrap(noteText),"left");add(wrap(look.footer),"center");add(wrap(SIGNATURE),"center",700);
      const height=b=>b.img?(Number(look.paperWidth)===58?200:260):b.rows.length*step+16;
      const total=blocks.reduce((sum,b)=>sum+height(b),pad*2);
      c.width=w*S;c.height=total*S;x.scale(S,S);x.fillStyle="#fff";x.fillRect(0,0,w,total);x.fillStyle="#000";x.textBaseline="top";
      const jw=(x.font=font(400),Math.max(0,...lines.map(l=>x.measureText(l).width)));
      let y=pad;
      for(const b of blocks){if(b.img){x.imageSmoothingEnabled=false;x.drawImage(img,(w-(Number(look.paperWidth)===58?180:240))/2,y+8,(Number(look.paperWidth)===58?180:240),(Number(look.paperWidth)===58?180:240));}else{x.font=font(b.weight);x.textAlign=b.align==="center"?"center":"left";const left=b.align==="center"?w/2:b.align==="journal"?(w-jw)/2:pad;b.rows.forEach((line,index)=>x.fillText(line,left,y+8+index*step));}y+=height(b);}
      x.strokeStyle="#000";if(tpl==="linije"){x.setLineDash([10,6]);x.lineWidth=3;x.strokeRect(10,10,w-20,total-20);x.setLineDash([]);}if(tpl==="istaknut"){x.lineWidth=5;x.strokeRect(6,6,w-12,total-12);x.lineWidth=2;x.strokeRect(15,15,w-30,total-30);}return c;
    }
    box.querySelector('[data-a="print"]').onclick=async()=>{
      const paper=box.querySelector(".fiscal-paper");
      const image=paper?.querySelector(".fiscal-original-qr img");
      const width=Number(receiptSettings.paperWidth)===58?58:80;
      if(!paper){alert("Račun nije spreman za štampu.");return;}
      if(image){
        try{
          if(!image.complete||!image.naturalWidth) await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(new Error("QR timeout")),12000);
            image.addEventListener("load",()=>{clearTimeout(timer);resolve();},{once:true});
            image.addEventListener("error",()=>{clearTimeout(timer);reject(new Error("QR load failed"));},{once:true});
          });
          if(image.decode) await image.decode();
          if(!image.naturalWidth) throw new Error("QR image empty");
        }catch(e){alert("QR kod nije uspeo da se učita. Sačekajte da se QR prikaže u pregledu, pa pokušajte ponovo.");return;}
      }
      const frame=document.createElement("iframe");
      frame.setAttribute("title","Priprema računa za štampu");
      frame.style.cssText="position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
      document.body.appendChild(frame);
      const doc=frame.contentDocument;
      doc.open();
      doc.write('<!doctype html><html><head><meta charset="utf-8"><title>'+escapeHtml(name)+'</title><style>@page{size:'+width+'mm auto;margin:0}*{box-sizing:border-box}html,body{margin:0!important;padding:0!important;width:'+width+'mm!important;background:#fff!important;color:#000!important}.fiscal-paper{display:block!important;width:'+(width-4)+'mm!important;max-width:'+(width-4)+'mm!important;margin:0 auto!important;padding:1mm!important;border:0!important;border-radius:0!important;box-shadow:none!important;overflow:visible!important;background:#fff!important}.fiscal-original-journal{display:block!important;width:100%!important;margin:0!important;padding:0!important;font: '+(width===58?'9':'10')+'px/1.3 "Courier New",monospace!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;word-break:normal!important;color:#000!important}.fiscal-original-qr{display:block!important;text-align:center!important;margin:2mm 0!important;break-inside:avoid!important;page-break-inside:avoid!important}.fiscal-original-qr img{display:block!important;width:'+(width===58?28:38)+'mm!important;height:auto!important;max-width:100%!important;margin:1mm auto!important;image-rendering:auto!important}.receipt-extra,.receipt-signature{font-size:9px!important;line-height:1.3!important;color:#000!important}a{color:#000!important;text-decoration:none!important}p{margin:1mm 0!important;font-size:8px!important;text-align:center!important}</style></head><body>'+paper.outerHTML+'</body></html>');
      doc.close();
      try{
        const printImage=doc.querySelector(".fiscal-original-qr img");
        if(printImage){
          if(!printImage.complete||!printImage.naturalWidth) await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(new Error("QR print timeout")),15000);
            printImage.onload=()=>{clearTimeout(timer);resolve();};
            printImage.onerror=()=>{clearTimeout(timer);reject(new Error("QR print image failed"));};
          });
          if(printImage.decode) await printImage.decode();
          if(!printImage.naturalWidth) throw new Error("QR missing in print frame");
        }
        await new Promise(resolve=>setTimeout(resolve,250));
        frame.contentWindow.focus();
        frame.contentWindow.print();
      }catch(e){
        alert("Štampa nije pokrenuta jer QR kod nije dostupan u dokumentu za štampu. Proverite da li se QR vidi u pregledu računa.");
      }finally{
        setTimeout(()=>frame.remove(),1500);
      }
    };
    box.querySelector('[data-a="pdf-open"]').onclick=()=>{if(pdf)window.open(pdf,"_blank","noopener");};
    box.querySelector('[data-a="png"]').onclick=async()=>{try{const a=document.createElement("a");a.href=(await canvas()).toDataURL("image/png");a.download=name+".png";a.click();}catch(error){alert("Slika nije sačuvana. Ako QR slika dolazi sa drugog domena, otvorite originalni PDF fiskalnog računa.");}};
    box.querySelector('[data-a="pdf"]').onclick=async()=>{if(!window.jspdf)return alert("PDF biblioteka nije učitana. Proverite internet vezu.");try{const c=await canvas(),h=80*c.height/c.width,pdfDoc=new window.jspdf.jsPDF({unit:"mm",format:[80,h],orientation:h>=80?"p":"l"});pdfDoc.addImage(c.toDataURL("image/png"),"PNG",0,0,80,h);pdfDoc.save(name+".pdf");}catch(error){alert("PDF kopija nije sačuvana. Otvorite originalni PDF fiskalnog računa.");}};
  }
  function openReceipt(invoice,opts={}){
    const d=document.createElement("dialog");d.className="mono-modal receipt-modal";
    const refund=invoice.cart?.racun==="Refundacija",kind=(invoice.cart?.promet||"Promet")+" - "+(invoice.cart?.racun||"Prodaja");
    d.innerHTML='<div class="modal-header no-print"><h2>'+escapeHtml(kind)+'</h2><button type="button" class="modal-close" aria-label="Zatvori">×</button></div><div class="modal-body"><p class="alert alert-warning no-print" hidden></p><div class="receipt"></div></div>';
    document.body.appendChild(d);document.body.classList.add("receipt-open");
    showReceipt(d.querySelector(".receipt"),invoice);
    if(refund&&!/РЕФУНДАЦИЈА/i.test(invoice.fiscal?.zurnal||"")){const w=d.querySelector(".alert");w.hidden=false;w.textContent="Ovo je refundacija, ali tekst koji je vratio FiskalAPI to ne navodi. Proverite sa FiskalAPI podrškom.";}
    if(opts.other){const b=document.createElement("button");b.type="button";b.className="btn btn-link no-print";b.textContent=opts.other.label;b.onclick=()=>{d.close();opts.other.open();};d.querySelector(".modal-body").appendChild(b);}
    d.querySelector(".modal-close").onclick=()=>d.close();
    d.onclose=()=>{d.remove();if(!document.querySelector(".receipt-modal"))document.body.classList.remove("receipt-open");opts.onClose?.();};
    d.showModal();
  }
  function decorate(){
    document.querySelectorAll(".tiles a, .user-menu a").forEach(a=>{const n=nav[a.getAttribute("href")];if(n)a.insertAdjacentHTML("afterbegin",icon(n)+" ");});
    const words=[["Odjavi","right-from-bracket"],["Novi artikal","plus"],["Sačuvaj sliku","image"],["Sačuvaj PDF","file-pdf"],["Sačuvaj","floppy-disk"],["Štampaj","print"],["Izmeni","pen"],["Obriši","trash"],["Isprazni korpu","trash"],["Uknjiži","print"],["Dodaj","plus"],["Zatvori avans","check-double"],["Refundiraj","rotate-left"],["Račun","receipt"],["Promeni profilnu","camera"]];
    const buttons=()=>document.querySelectorAll(".btn, .small-btn, .user-menu button").forEach(b=>{if(b.querySelector("i"))return;const w=words.find(x=>b.textContent.includes(x[0]));if(w){b.textContent=b.textContent.replace(/[＋←→]/g,"").trim();b.insertAdjacentHTML("afterbegin",icon(w[1])+" ");}});
    buttons();new MutationObserver(buttons).observe(document.body,{childList:true,subtree:true});
  }
  window.MONO={SIGNATURE,showReceipt,openReceipt,init,getProducts,saveProducts,saveReceipts,saveCompany,getCarts,saveCarts,getCart,saveCart,money,escapeHtml,userKey,getUser:()=>currentUser,loadTaxLabels,fillTaxSelect};
})();