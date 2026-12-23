/**
 * Refuses `javascript:` addresses, which only a policy named `default` can let through, in the page
 * and its frames. The rest only keeps their other code and workers going (docs/internals/05_remote.md).
 */
const guard = String.raw`(function guard(){
const g=globalThis,T=g.trustedTypes,d=g.document,{apply,construct}=Reflect,{startsWith}=String.prototype;
if(!T||!/Chrome\//.test(navigator.userAgent))return;
const pass=s=>s,make=T.createPolicy.bind(T),sinks={__proto__:null,eval:1,Function:1,"Window setTimeout":1,"Window setInterval":1,"HTMLScriptElement text":1,"HTMLScriptElement textContent":1,"HTMLScriptElement innerText":1,"SVGScriptElement text":1};
let named,refused;
if(!T.defaultPolicy)try{
make("default",{createHTML:pass,createScriptURL:pass,createScript:d?(s,t,k)=>sinks[k]||apply(startsWith,k,["Element on"])?s:null:pass});
if(d){const m=d.createElement("meta");m.httpEquiv="Content-Security-Policy";m.content="require-trusted-types-for 'script'; trusted-types page 'allow-duplicates'";d.head.append(m);m.remove();named=true}
}catch{named=refused=true}
if(named)T.createPolicy=(n,r)=>make("page",r);
const setter=(C,k,f)=>{const P=g[C]?.prototype,D=P&&Object.getOwnPropertyDescriptor(P,k);if(D)Object.defineProperty(P,k,{...D,set(v){D.set.call(this,f(v===null?"":v))}})};
const method=(o,k,f)=>{const m=o?.[k];if(m)o[k]=function(...a){return apply(m,this,f(a,this))}};
const workers=f=>{for(const k of["Worker","SharedWorker"])if(g[k])g[k]=new Proxy(g[k],{construct:(C,[u,...r])=>construct(C,[f(String(u)),...r])})};
if(refused){
const p=make("page",{createHTML:pass,createScript:pass,createScriptURL:pass}),H=v=>p.createHTML(v),S=v=>p.createScript(v),U=v=>p.createScriptURL(v);
for(const [C,k,f]of[["Element","innerHTML",H],["Element","outerHTML",H],["ShadowRoot","innerHTML",H],["HTMLIFrameElement","srcdoc",H],["HTMLScriptElement","src",U],["HTMLScriptElement","text",S],["HTMLScriptElement","textContent",S],["HTMLScriptElement","innerText",S]])setter(C,k,f);
if(d){
const first=([a,...r])=>[H(a),...r],E=Element.prototype;
for(const [o,k]of[[E,"setHTMLUnsafe"],[ShadowRoot.prototype,"setHTMLUnsafe"],[Range.prototype,"createContextualFragment"],[DOMParser.prototype,"parseFromString"]])method(o,k,first);
method(E,"insertAdjacentHTML",([w,h])=>[w,H(h)]);
for(const k of["write","writeln"])method(Document.prototype,k,a=>[H(a.join(""))]);
const types={TrustedHTML:H,TrustedScript:S,TrustedScriptURL:U};
method(E,"setAttribute",([n,v],e)=>[n,(types[T.getAttributeType(e.localName,String(n).toLowerCase(),e.namespaceURI)]??pass)(v)]);
}
for(const k of["setTimeout","setInterval"])method(g,k,([a,...r])=>[typeof a==="string"?S(a):a,...r]);
method(g,"importScripts",a=>a.map(U));
const run=g.eval,compile=a=>run(S("(function anonymous("+a.slice(0,-1)+"\n) {\n"+(a.at(-1)??"")+"\n})"));
g.eval=c=>typeof c==="string"?run(S(c)):c;
g.Function=Function.prototype.constructor=new Proxy(Function,{apply:(t,x,a)=>compile(a),construct:(t,a)=>compile(a)});
workers(U);
}
const code="("+guard+")();",html="<script>"+code+"<\/script>",page="<!doctype html>"+html,blobs=new Map(),{createObjectURL,revokeObjectURL}=URL;
URL.createObjectURL=b=>{const u=createObjectURL.call(URL,b);if(b instanceof Blob)blobs.set(u,b);return u};
URL.revokeObjectURL=u=>{blobs.delete(String(u));revokeObjectURL.call(URL,u)};
const before=(url,start)=>{const b=blobs.get(url);if(b)return createObjectURL.call(URL,new Blob([start,b],{type:b.type}));
const m=/^data:[^,]*?(;base64)?,/i.exec(url);if(!m)return url;
return m[0]+(m[1]?btoa(start.padEnd(Math.ceil(start.length/3)*3)):encodeURIComponent(start))+url.slice(m[0].length)};
workers(u=>before(u,code));
if(!d)return;
const made=new Set(),frame={srcdoc:v=>String(v).startsWith(html)?v:html+v,src:v=>{const u=String(v);if(made.has(u)||!(blobs.get(u)?.type.startsWith("text/html")||/^data:text\/html\b/i.test(u)))return v;const w=before(u,page);made.add(w);return w}};
for(const k in frame)setter("HTMLIFrameElement",k,frame[k]);
method(Element.prototype,"setAttribute",([n,v],e)=>[n,e.localName==="iframe"&&Object.hasOwn(frame,String(n).toLowerCase())?frame[String(n).toLowerCase()](v):v]);
const fix=f=>{for(const k in frame){const v=f.getAttribute(k);if(v!==null&&frame[k](v)!==v)f[k]=v}};
new MutationObserver(l=>{for(const r of l)for(const n of r.addedNodes)if(n.localName==="iframe")fix(n);else if(n.querySelectorAll)n.querySelectorAll("iframe").forEach(fix)}).observe(d,{childList:true,subtree:true});
d.currentScript?.remove();
})();`;

export const HTML_PAGE_GUARD_SCRIPT = `<script>${guard}</script>`;

// What a parser skips before the first tag, up to a doctype: a script ahead of that would change
// how the page is laid out. One this doesn't recognize goes after the script instead.
const BEFORE_FIRST_TAG =
  /^(?:\u00EF\u00BB\u00BF)?(?:[\t\n\f\r ]|<!--(?!-?>)(?:(?!--!?>)[\s\S])*--!?>)*<!doctype[^>]*>/i;

/** A page's first bytes with the guard before anything of the page's own. */
export function guardHtmlPage(start: Uint8Array): Uint8Array<ArrayBuffer> {
  const at =
    BEFORE_FIRST_TAG.exec(new TextDecoder("latin1").decode(start.subarray(0, 4096)))?.[0].length ??
    0;
  const script = new TextEncoder().encode(HTML_PAGE_GUARD_SCRIPT);
  const page = new Uint8Array(start.byteLength + script.byteLength);
  page.set(start.subarray(0, at));
  page.set(script, at);
  page.set(start.subarray(at), at + script.byteLength);
  return page;
}
