(() => {
  const $ = (id) => document.getElementById(id);
  const keys = { products: "mono_products_", carts: "mono_carts_", completed: "mono_completed_" };
  let username = "";
  let currentUser = null;
  function read(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; } }
  function write(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  function userKey() { return encodeURIComponent(username || "guest"); }
  function getProducts() { return read(keys.products + userKey(), []); }
  function saveProducts(v) { write(keys.products + userKey(), v); }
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
  async function init(active) {
    const res=await fetch("/api/auth/me",{credentials:"same-origin",cache:"no-store"});
    if(res.status===401){location.replace("/");return false;}
    const data=await res.json(); if(!res.ok||!data.user){location.replace("/");return false;}
    username=data.user.username;
    currentUser=data.user;
    $("header-name").textContent=data.user.ownerName||username;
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
    menu.innerHTML='<a href="/podesavanja/">Podešavanja</a><button type="button">Odjavi se</button>';
    document.querySelector(".header-right").appendChild(menu);
    $("avatar").title="Nalog";
    $("avatar").addEventListener("click",e=>{e.stopPropagation();menu.hidden=!menu.hidden;});
    document.addEventListener("click",e=>{if(!menu.contains(e.target))menu.hidden=true;});
    menu.querySelector("button").onclick=()=>$("logout").click();
    showAvatar(localStorage.getItem("mono_avatar_"+userKey()));
    document.querySelectorAll("[data-nav]").forEach(a=>{if(a.dataset.nav===active)a.classList.add("active");});
    return true;
  }
  function showAvatar(src){const el=$("avatar");if(src){el.innerHTML="";const img=document.createElement("img");img.src=src;img.alt="Profilna slika";el.appendChild(img);}else{el.textContent=(document.getElementById("header-name").textContent||"?").split(/\s+/).slice(0,2).map(x=>x[0]).join("").toUpperCase();}}
  function openMenu(){$("sidebar").classList.add("show");$("sidebar-shade").classList.add("show");}
  function closeMenu(){$("sidebar").classList.remove("show");$("sidebar-shade").classList.remove("show");}
  document.addEventListener("keydown",e=>{if(e.key==="Escape")closeMenu();});
  function showReceipt(box,invoice){
    const f=invoice.fiscal||{},journal=String(f.zurnal||"").trim();
    const qr=typeof f.qrKod==="string"&&f.qrKod?(f.qrKod.startsWith("data:")?f.qrKod:"data:image/gif;base64,"+f.qrKod):"";
    box.classList.add("receipt");box.style.display="block";box.hidden=false;
    if(!journal){box.textContent="FiskalAPI nije poslao žurnal za ovaj račun.";return;}
    box.innerHTML='<div class="fiscal-paper"><pre class="fiscal-original-journal">'+escapeHtml(journal)+'</pre>'+(qr?'<div class="fiscal-original-qr"><img alt="QR kod" src="'+escapeHtml(qr)+'"></div>':'')+'</div><div class="receipt-actions no-print"><button class="btn btn-primary" data-a="print">Štampaj</button><button class="btn btn-outline-secondary" data-a="png">Sačuvaj sliku</button><button class="btn btn-outline-secondary" data-a="pdf">Sačuvaj PDF</button></div>';
    const name="racun-"+String(invoice.number||"test").replace(/[^\w-]/g,"_");
    async function canvas(){
      const lines=journal.split(/\r?\n/),c=document.createElement("canvas"),x=c.getContext("2d"),font='18px "Courier New",monospace';
      x.font=font;const w=Math.ceil(Math.max(360,...lines.map(l=>x.measureText(l).width)))+40;
      let img=null;if(qr){img=new Image();img.src=qr;await img.decode();}
      c.width=w;c.height=lines.length*23+40+(img?300:0);
      x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);x.fillStyle="#000";x.font=font;
      lines.forEach((l,i)=>x.fillText(l,20,36+i*23));
      if(img){x.imageSmoothingEnabled=false;x.drawImage(img,(w-280)/2,lines.length*23+40,280,280);}
      return c;
    }
    box.querySelector('[data-a="print"]').onclick=()=>window.print();
    box.querySelector('[data-a="png"]').onclick=async()=>{const a=document.createElement("a");a.href=(await canvas()).toDataURL("image/png");a.download=name+".png";a.click();};
    box.querySelector('[data-a="pdf"]').onclick=async()=>{
      if(!window.jspdf)return alert("PDF biblioteka nije učitana. Proverite internet vezu.");
      const c=await canvas(),h=80*c.height/c.width,pdf=new window.jspdf.jsPDF({unit:"mm",format:[80,h],orientation:h>=80?"p":"l"});
      pdf.addImage(c.toDataURL("image/png"),"PNG",0,0,80,h);pdf.save(name+".pdf");
    };
  }
  window.MONO={showReceipt,init,getProducts,saveProducts,getCarts,saveCarts,getCart,saveCart,money,escapeHtml,userKey,getUser:()=>currentUser,loadTaxLabels,fillTaxSelect};
})();