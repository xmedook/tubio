(function(){
  window.__twq=location.search?'&'+location.search.slice(1):'';
  window.dataLayer=window.dataLayer||[];
  var P=JSON.parse(document.getElementById('bus').getAttribute('data-paquetes')||'{}');
  var form=document.getElementById('bf'),qs=[].slice.call(form.querySelectorAll('.q')),i=0,A={};
  var bp=document.getElementById('bp'),bpp=document.getElementById('bpp'),bpr=document.getElementById('bpr'),back=document.getElementById('batras'),res=document.getElementById('res');
  var CK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square" aria-hidden="true"><path d="M4 12l5 5L20 6"/></svg>';
  function show(n){
    i=n;qs.forEach(function(q,k){q.hidden=k!==n});
    var pc=Math.round((n+1)/3*100);bp.textContent='Pregunta '+(n+1)+' de 3';bpp.textContent=pc+'%';bpr.style.width=pc+'%';
    back.hidden=n===0;form.hidden=false;res.classList.remove('on');
  }
  function elegir(){
    var id;
    if(A.q3==='si'||A.q1==='tienda')id='tienda';
    else if(A.q1==='promo'||A.q2==='1')id='landing';
    else if(A.q2==='muchas')id='negocio';
    else id='basico';
    var d=P[id];
    document.getElementById('rnom').textContent=d.n;
    document.getElementById('rpr').innerHTML=d.p+' <small>IVA incluido · pago único</small>';
    document.getElementById('rtxt').textContent=d.t;
    document.getElementById('rul').innerHTML=d.l.map(function(x){return '<li>'+CK+x+'</li>'}).join('');
    var b=document.getElementById('rbtn');b.textContent='Comprar '+d.n+' · '+d.p;b.setAttribute('data-paq',id);b.setAttribute('href','/web/comprar?paquete='+id+(window.__twq||''));
    form.hidden=true;res.classList.add('on');res.focus({preventScroll:true});
    window.dataLayer.push({event:'paquete_sugerido',paquete:id,q1:A.q1,q2:A.q2,q3:A.q3});
  }
  form.addEventListener('change',function(e){
    var t=e.target;if(t.type!=='radio')return;A[t.name]=t.value;
    setTimeout(function(){ if(i<2)show(i+1); else elegir(); },180);
  });
  back.addEventListener('click',function(){ if(i>0)show(i-1) });
  document.getElementById('rreset').addEventListener('click',function(){A={};form.reset();show(0)});
  /* eventos de clic (GA4/Meta): se conectan en producción */
  document.addEventListener('click',function(e){var a=e.target.closest('[data-ev]');if(a)window.dataLayer.push({event:a.getAttribute('data-ev'),paquete:a.getAttribute('data-paq')||undefined})});
  /* barra fija en móvil: aparece al pasar el héroe, se oculta sobre el buscador y el cierre */
  var fija=document.getElementById('fija'),hero=document.querySelector('.hero'),bus=document.getElementById('buscador'),cie=document.querySelector('.cierre');
  var vis={h:true,b:false,c:false};
  function upd(){fija.classList.toggle('on',!vis.h&&!vis.b&&!vis.c)}
  if('IntersectionObserver' in window){
    new IntersectionObserver(function(en){vis.h=en[0].isIntersecting;upd()},{threshold:0}).observe(hero);
    new IntersectionObserver(function(en){vis.b=en[0].isIntersecting;upd()},{threshold:.1}).observe(bus);
    new IntersectionObserver(function(en){vis.c=en[0].isIntersecting;upd()},{threshold:.1}).observe(cie);
  }
})();

/* teléfono del hero: demo real en iframe que baja y sube despacio; respeta «reducir movimiento» */
(function(){
  var f=document.querySelector('.demo-if');if(!f)return;
  var box=f.parentNode,W=+f.getAttribute('data-w')||375,H=+f.getAttribute('data-h')||6800,anim=null;
  var still=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  function fit(){
    var s=box.clientWidth/W;f.style.width=W+'px';f.style.height=H+'px';
    var dist=Math.max(0,H*s-box.clientHeight);
    if(anim)anim.cancel();
    f.style.transform='scale('+s+')';
    if(still||!dist||!f.animate)return;
    anim=f.animate([{transform:'translateY(0) scale('+s+')'},{transform:'translateY(-'+dist+'px) scale('+s+')'}],{duration:Math.max(25000,dist*22),direction:'alternate',iterations:Infinity,easing:'ease-in-out',delay:1500});
  }
  function load(){f.addEventListener('load',function(){f.classList.add('on');fit()});f.src=f.getAttribute('data-src');}
  if(document.readyState==='complete')load();else window.addEventListener('load',load);
  window.addEventListener('resize',function(){if(f.classList.contains('on'))fit()});
  var tel=box.closest('.tel');if(tel){tel.addEventListener('mouseenter',function(){anim&&anim.pause()});tel.addEventListener('mouseleave',function(){anim&&anim.play()});}
})();
