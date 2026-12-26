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
    $("avatar").addEventListener("click",()=>$("avatar-file").click());
    showAvatar(localStorage.getItem("mono_avatar_"+userKey()));
    document.querySelectorAll("[data-nav]").forEach(a=>{if(a.dataset.nav===active)a.classList.add("active");});
    return true;
  }
  function showAvatar(src){const el=$("avatar");if(src){el.innerHTML="";const img=document.createElement("img");img.src=src;img.alt="Profilna slika";el.appendChild(img);}else{el.textContent=(document.getElementById("header-name").textContent||"?").split(/\s+/).slice(0,2).map(x=>x[0]).join("").toUpperCase();}}
  function openMenu(){$("sidebar").classList.add("show");$("sidebar-shade").classList.add("show");}
  function closeMenu(){$("sidebar").classList.remove("show");$("sidebar-shade").classList.remove("show");}
  document.addEventListener("keydown",e=>{if(e.key==="Escape")closeMenu();});
  window.MONO={init,getProducts,saveProducts,getCarts,saveCarts,getCart,saveCart,money,escapeHtml,userKey,getUser:()=>currentUser};
})();