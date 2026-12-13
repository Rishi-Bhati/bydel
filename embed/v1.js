"use strict";(()=>{function G(){return window.turnstile}var ae="__BYDEL_PROJECT_URL__",he=/^#[0-9a-f]{6}$/i,ge=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,_e=`
:host { display: block; }
:host([hidden]) { display: none; }
.root {
  all: initial;
  display: block;
  box-sizing: border-box;
  font-family: var(--bydel-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif);
  font-size: 15px;
  line-height: 1.5;
  text-align: left;
  direction: ltr;
  --_bg: #ffffff;
  --_sunk: #fafaf9;
  --_ink: #141518;
  --_ink2: #45484e;
  --_muted: #5c6068;
  --_line: #d6d5d0;
  --_ctrl: #767980;
  --_on-ink: #ffffff;
  --_ok: #1c7a4f;
  --_ok-bg: #eef8f3;
  --_fail: #b3232f;
  --_fail-bg: #fdf2f3;
  --_r: var(--bydel-radius, 6px);
  --_accent: var(--bydel-accent, var(--_brand-accent, #3a5aff));
  color: var(--_ink);
  color-scheme: light;
}
.root.theme-dark {
  color-scheme: dark;
  --_bg: #121317;
  --_sunk: #1a1c22;
  --_ink: #ecedee;
  --_ink2: #b6bac0;
  --_muted: #9aa0a8;
  --_line: #2c2f34;
  --_ctrl: #6d737c;
  --_on-ink: #0b0c0e;
  --_ok: #5ccf9c;
  --_ok-bg: #12261d;
  --_fail: #ff8f8f;
  --_fail-bg: #2a1417;
}
@media (prefers-color-scheme: dark) {
  .root.theme-auto {
    color-scheme: dark;
    --_bg: #121317;
    --_sunk: #1a1c22;
    --_ink: #ecedee;
    --_ink2: #b6bac0;
    --_muted: #9aa0a8;
    --_line: #2c2f34;
    --_ctrl: #6d737c;
    --_on-ink: #0b0c0e;
    --_ok: #5ccf9c;
    --_ok-bg: #12261d;
    --_fail: #ff8f8f;
    --_fail-bg: #2a1417;
  }
}
*, *::before, *::after { box-sizing: border-box; }
.card {
  width: 100%;
  background: var(--_bg);
  color: var(--_ink);
  border: 1px solid var(--_line);
  border-radius: var(--_r);
  padding: 20px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--_ink2);
}
.blip { width: 24px; height: 11px; color: var(--_accent); flex-shrink: 0; }
.title { margin: 0 0 6px; font-size: 20px; font-weight: 600; line-height: 1.25; color: var(--_ink); }
.desc { margin: 0 0 16px; font-size: 14px; color: var(--_ink2); }
.field { margin: 0 0 14px; }
.label { display: block; margin: 0 0 6px; font-size: 13.5px; font-weight: 500; color: var(--_ink); }
.opt { font-weight: 400; color: var(--_muted); }
.input {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 9px 12px;
  border: 1px solid var(--_ctrl);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_bg);
  color: var(--_ink);
  font: inherit;
  font-size: 15px;
}
.input:hover { border-color: var(--_ink2); }
.input[aria-invalid="true"] { border-color: var(--_fail); }
.input:focus-visible, .btn:focus-visible, a:focus-visible, input:focus-visible, .alert:focus-visible {
  outline: 2px solid var(--_accent);
  outline-offset: 2px;
}
.fieldset { margin: 0 0 14px; padding: 0; border: 0; min-width: 0; }
.legend { margin: 0 0 8px; padding: 0; font-size: 13.5px; font-weight: 500; color: var(--_ink); }
.choice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-height: 44px;
  padding: 9px 12px;
  margin: 0 0 6px;
  border: 1px solid var(--_line);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_sunk);
  cursor: pointer;
}
.choice:last-child { margin-bottom: 0; }
.choice:hover { border-color: var(--_ctrl); }
.choice:has(input:checked) { border-color: var(--_accent); box-shadow: inset 3px 0 0 var(--_accent); }
.choice input { margin: 3px 0 0; width: 16px; height: 16px; flex-shrink: 0; accent-color: var(--_accent); }
.choice-text { display: block; font-size: 14px; color: var(--_ink); }
.choice-desc { display: block; margin-top: 2px; font-size: 13px; color: var(--_muted); }
.alert {
  margin: 0 0 14px;
  padding: 10px 12px;
  border-radius: calc(var(--_r) * 0.8);
  border: 1px solid var(--_fail);
  background: var(--_fail-bg);
  color: var(--_fail);
  font-size: 13.5px;
}
.alert:empty { margin: 0; padding: 0; border: 0; background: transparent; }
.alert a, .status a { color: inherit; font-weight: 600; text-decoration: underline; }
.status {
  padding: 4px 0;
  color: var(--_ink);
}
.status:focus { outline: none; }
.badge {
  display: inline-block;
  margin: 0 0 10px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  background: var(--_ok-bg);
  color: var(--_ok);
}
.actions { margin-top: 16px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 44px;
  padding: 10px 18px;
  border: 1px solid var(--_ink);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_ink);
  color: var(--_on-ink);
  font: inherit;
  font-size: 15px;
  font-weight: 500;
  cursor: pointer;
}
.btn:hover:not(:disabled) { opacity: 0.9; }
.btn:disabled { opacity: 0.65; cursor: progress; }
.hp { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.turnstile { margin: 0 0 14px; }
.foot { margin: 12px 0 0; font-size: 12.5px; color: var(--_muted); display: flex; justify-content: space-between; gap: 8px; }
.foot a { color: var(--_muted); text-decoration: underline; }
.foot a:hover { color: var(--_ink); }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`,B=new WeakSet,se=new Map,z=null,ve=0;function O(e){return e.replace(/\/+$/,"")}function ye(){if(/^https?:\/\//i.test(ae))return O(ae);let e=document.currentScript,n=e?[e]:Array.from(document.scripts);for(let r=n.length-1;r>=0;r--){let a=n[r]?.src||"",d=a.indexOf("/embed/v1.js");if(d>0)return O(a.slice(0,d))}return""}var ke=ye();function de(e){let n=e.getAttribute("data-project-url")||e.getAttribute("data-bydel-url");if(n){let r=$(n.trim());if(r)return O(r)}if(e.tagName==="FORM"){let r=e.getAttribute("action");if(r)try{let a=new URL(r,location.href).toString(),d=/^(.*?)\/v1\/subscribe\/?$/.exec(a);if(d?.[1]){let f=$(d[1]);if(f)return O(f)}}catch{}}return ke}function $(e){if(!e)return null;try{let n=new URL(e);return n.protocol==="https:"||n.protocol==="http:"?n.toString():null}catch{return null}}function ue(e){let n=e.trim();return n.length>0&&n.length<=254&&!/[\r\n]/.test(n)&&ge.test(n)}function x(e,n){switch(e){case"invalid_email":return"Please enter a valid email address.";case"signup_closed":return"New subscriptions are closed right now.";case"challenge_required":return"Verification is required to finish subscribing.";case"origin_not_allowed":return"This website is not allowed to submit signups for this project.";case"invalid_channel":return"Please choose an available channel.";case"invalid_topics":return"One or more selected topics are not available.";case"rate_limited":case"too_many_requests":return n?`Too many attempts. Please wait ${n} seconds and try again.`:"Too many attempts. Please try again in a few minutes.";case"project_paused":return"Subscriptions are temporarily paused.";default:return"Could not subscribe right now. Please try again."}}function xe(e){let n=se.get(e);if(n)return n;let r=fetch(`${e}/v1/config`,{method:"GET",headers:{Accept:"application/json"},credentials:"omit"}).then(async a=>{let d=await a.json().catch(()=>null);if(!a.ok||!d?.ok)throw new Error(d?.error||`http_${a.status}`);return d});return se.set(e,r),r}function pe(e,n){return fetch(e,{method:"POST",headers:{"Content-Type":"application/json; charset=utf-8",Accept:"application/json"},credentials:"omit",body:JSON.stringify(n)}).then(async r=>{let a=await r.json().catch(()=>null);return!a||typeof a.ok!="boolean"?{ok:!1,error:`http_${r.status}`}:a})}function we(){return G()?Promise.resolve():z||(z=new Promise((e,n)=>{let r=document.createElement("script");r.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",r.async=!0,r.defer=!0,r.onload=()=>e(),r.onerror=()=>n(new Error("turnstile_load_failed")),document.head.appendChild(r)}),z)}function t(e,n,r){let a=document.createElement(e);if(n)for(let[d,f]of Object.entries(n))a.setAttribute(d,f);return r!==void 0&&(a.textContent=r),a}function oe(){let e="http://www.w3.org/2000/svg",n=document.createElementNS(e,"svg");n.setAttribute("viewBox","0 0 30 14"),n.setAttribute("class","blip"),n.setAttribute("aria-hidden","true");let r=document.createElementNS(e,"path");r.setAttribute("d","M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5"),r.setAttribute("fill","none"),r.setAttribute("stroke","currentColor"),r.setAttribute("stroke-width","1.5"),r.setAttribute("stroke-linecap","round"),r.setAttribute("stroke-linejoin","round");let a=document.createElementNS(e,"circle");return a.setAttribute("cx","25.5"),a.setAttribute("cy","8"),a.setAttribute("r","1.9"),a.setAttribute("fill","currentColor"),n.append(r,a),n}function y(e,n,r,a=!1){e.replaceChildren(),e.appendChild(document.createTextNode(n));let d=$(r);if(d){e.appendChild(document.createTextNode(" "));let f=t("a",{href:d,target:"_blank",rel:"noopener noreferrer"},"Complete verification");e.appendChild(f)}a&&e.focus()}function Ae(e){if(B.has(e)||e.shadowRoot)return;B.add(e);let n=e.attachShadow({mode:"open"}),r=t("style");r.textContent=_e;let a=(e.getAttribute("data-theme")||"auto").toLowerCase(),f=t("div",{class:`root ${a==="light"?"theme-light":a==="dark"?"theme-dark":"theme-auto"}`,part:"root"}),m=t("div",{class:"card",part:"card","aria-busy":"true"});m.appendChild(t("p",{class:"desc",role:"status"},"Loading signup form\u2026")),f.appendChild(m),n.append(r,f);let g=de(e);if(!g){m.removeAttribute("aria-busy");let i=t("div",{class:"alert",role:"alert"});y(i,"Missing Bydel project URL."),m.replaceChildren(i);return}xe(g).then(i=>{m.removeAttribute("aria-busy");let c=i.project?.brand?.accent;c&&he.test(c)&&f.style.setProperty("--_brand-accent",c);let o=i.texts||{},w=i.project?.brand?.wordmark||i.project?.name||"Bydel",_=e.getAttribute("data-brand")==="off",M=e.getAttribute("data-name")==="off",j=e.getAttribute("data-topics")==="off",A=e.getAttribute("data-channel")||e.getAttribute("data-channels"),R=A==="off",I=e.getAttribute("data-platform")||"website",u=e.getAttribute("data-source")||"website",C=[];if(!_){let s=t("div",{class:"brand"});s.append(oe(),t("span",void 0,w)),C.push(s)}if(i.project?.public_signup===!1){C.push(t("h2",{class:"title"},o.closed_heading||"Signups are closed"),t("p",{class:"desc"},o.closed_body||"New subscriptions are not open right now.")),m.replaceChildren(...C);return}let Y="bydel-h",J="bydel-d",q="bydel-err",be=t("h2",{class:"title",id:Y},o.prompt_heading||"Stay up to date"),fe=t("p",{class:"desc",id:J},o.prompt_body||"Get release notes and occasional news."),h=t("form",{novalidate:"","aria-labelledby":Y,"aria-describedby":J}),S=t("div",{class:"alert",id:q,role:"alert","aria-live":"assertive",tabindex:"-1"});h.appendChild(S);let U=t("div",{class:"field"});U.appendChild(t("label",{class:"label",for:"bydel-email"},o.email_label||"Email"));let k=t("input",{class:"input",id:"bydel-email",name:"email",type:"email",required:"",maxlength:"254",autocomplete:"email",placeholder:"you@example.com"});U.appendChild(k),h.appendChild(U);let P=null;if(!M){let s=t("div",{class:"field"}),p=t("label",{class:"label",for:"bydel-name"},`${o.name_label||"Name"} `);p.appendChild(t("span",{class:"opt"},"(optional)")),P=t("input",{class:"input",id:"bydel-name",name:"name",type:"text",maxlength:"100",autocomplete:"name"}),s.append(p,P),h.appendChild(s)}let T=i.channels||[],W=!R&&(T.length>1||T.some(s=>s.beta)),N=T.find(s=>s.default)?.id||T[0]?.id||"";if(A&&A!=="off"&&T.some(s=>s.id===A)&&(N=A),W){let s=t("fieldset",{class:"fieldset"});s.appendChild(t("legend",{class:"legend"},o.channel_label||"Channel"));for(let p of T){let b=t("label",{class:"choice"}),l=t("input",{type:"radio",name:"channel",value:p.id});p.id===N&&(l.checked=!0);let v=t("span",{class:"choice-text"},p.label);b.append(l,v),s.appendChild(b)}h.appendChild(s)}let X=i.topics||[],Q=!j&&X.length>0;if(Q){let s=t("fieldset",{class:"fieldset"});s.appendChild(t("legend",{class:"legend"},o.topics_label||"Topics"));for(let p of X){let b=t("label",{class:"choice"}),l=t("input",{type:"checkbox",name:"topics",value:p.id});l.checked=!0;let v=t("span",{class:"choice-text"},p.label);p.description&&v.appendChild(t("span",{class:"choice-desc"},p.description)),b.append(l,v),s.appendChild(b)}h.appendChild(s)}let Z=t("input",{class:"hp",type:"text",name:"hp",tabindex:"-1","aria-hidden":"true",autocomplete:"off"});h.appendChild(Z);let L="",F=null,ee=i.turnstile?.mode&&i.turnstile.mode!=="off"?i.turnstile.site_key:null;if(ee){let s=t("div",{class:"turnstile"});s.appendChild(t("slot",{name:"turnstile"})),h.appendChild(s);let p=t("div",{slot:"turnstile"});e.appendChild(p),we().then(()=>{let b=G();b&&(F=b.render(p,{sitekey:ee,theme:a==="light"||a==="dark"?a:"auto",callback:l=>{L=l},"expired-callback":()=>{L=""},"error-callback":()=>{L=""}}))}).catch(()=>{})}let te=t("div",{class:"actions"}),ne=o.subscribe_button||"Subscribe",E=t("button",{class:"btn",type:"submit"},ne);te.appendChild(E),h.appendChild(te);let me=Date.now(),D=!1;h.addEventListener("submit",async s=>{if(s.preventDefault(),D)return;S.textContent="",k.removeAttribute("aria-invalid"),k.removeAttribute("aria-describedby");let p=k.value.trim();if(!ue(p)){k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",q),y(S,x("invalid_email")),k.focus();return}let b={email:p,platform:I,source:u,hp:Z.value,started_at:me};if(P&&P.value.trim()&&(b.name=P.value.trim()),W){let l=h.querySelector('input[name="channel"]:checked');l&&(b.channel=l.value)}else N&&(b.channel=N);Q&&(b.topics=Array.from(h.querySelectorAll('input[name="topics"]:checked')).map(l=>l.value)),L&&(b.turnstile_token=L),D=!0,E.disabled=!0,E.setAttribute("aria-busy","true"),E.textContent="Subscribing\u2026";try{let l=await pe(`${g}/v1/subscribe`,b);if(l.ok){let v=l.next==="done",H=t("div",{class:"status",role:"status","aria-live":"polite",tabindex:"-1"});H.appendChild(t("span",{class:"badge"},v?"Subscribed":"Confirmation sent")),H.appendChild(t("h2",{class:"title"},v?o.done_heading||"You're subscribed":o.check_email_heading||"Check your inbox")),H.appendChild(t("p",{class:"desc"},v?o.done_body||"Thanks for signing up.":o.check_email_body||"Click the confirmation link we just sent you."));let K=[];if(!_){let re=t("div",{class:"brand"});re.append(oe(),t("span",void 0,w)),K.push(re)}K.push(H),m.replaceChildren(...K),H.focus()}else{let v=G();F&&v?.reset&&(L="",v.reset(F)),l.error==="invalid_email"?(k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",q),y(S,x(l.error,l.retry_after),l.challenge_url),k.focus()):y(S,x(l.error,l.retry_after),l.challenge_url,!0)}}catch{y(S,x("network_error"),void 0,!0)}finally{D=!1,E.isConnected&&(E.disabled=!1,E.removeAttribute("aria-busy"),E.textContent=ne)}}),C.push(be,fe,h);let ie=$(i.project?.brand?.privacy_url);if(ie){let s=t("div",{class:"foot"});s.appendChild(t("span",void 0,"Sent with Bydel")),s.appendChild(t("a",{href:ie,target:"_blank",rel:"noopener noreferrer"},"Privacy")),C.push(s)}m.replaceChildren(...C)}).catch(i=>{m.removeAttribute("aria-busy");let c=i instanceof Error?i.message:void 0,o=t("div",{class:"alert",role:"alert"});y(o,x(c));let w=t("p",{class:"desc"}),_=t("a",{href:`${g}/subscribe`,target:"_blank",rel:"noopener noreferrer"},"Open signup page");w.appendChild(_),m.replaceChildren(o,w)})}function le(e){return e==="check_email"?{ok:!0,text:"Check your inbox \u2014 click the confirmation link we just sent you."}:e==="done"?{ok:!0,text:"You're subscribed \u2014 thanks for signing up."}:{ok:!1,text:x(e)}}function ce(e){let n=e.querySelector("[data-bydel-status]");return n||(n=t("div",{"data-bydel-status":"",tabindex:"-1"}),e.appendChild(n)),n.id||(n.id=`bydel-status-${++ve}`),n.hasAttribute("tabindex")||n.setAttribute("tabindex","-1"),n}function Ce(e){if(B.has(e))return;B.add(e);let n=Date.now(),r=de(e),a=e.getAttribute("action"),d=a&&/\/v1\/subscribe\/?$/.test(a)?new URL(a,location.href).toString():r?`${r}/v1/subscribe`:"";d&&(e.noValidate=!0);let f=new URLSearchParams(location.search).get("bydel");if(f){let g=ce(e),i=le(f);g.setAttribute("role",i.ok?"status":"alert"),g.setAttribute("aria-live",i.ok?"polite":"assertive"),g.setAttribute("data-state",f),y(g,i.text)}let m=!1;e.addEventListener("submit",async g=>{if(!d||(g.preventDefault(),m))return;let i=ce(e),c=e.querySelector('input[name="email"]');c&&(c.removeAttribute("aria-invalid"),c.getAttribute("aria-describedby")===i.id&&c.removeAttribute("aria-describedby"));let o=new FormData(e),w=String(o.get("email")||"").trim();if(!ue(w)){i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","invalid_email"),y(i,x("invalid_email")),c?(c.setAttribute("aria-invalid","true"),c.hasAttribute("aria-describedby")||c.setAttribute("aria-describedby",i.id),c.focus()):i.focus();return}let _={email:w,platform:String(o.get("platform")||"website"),source:String(o.get("source")||"website"),started_at:n},M=o.get("name");typeof M=="string"&&M.trim()&&(_.name=M.trim());let j=o.get("channel");typeof j=="string"&&j.trim()&&(_.channel=j.trim()),e.querySelector('[name="topics"]')&&(_.topics=o.getAll("topics").map(String));let A=o.get("hp");typeof A=="string"&&(_.hp=A);let R=o.get("turnstile_token")||o.get("cf-turnstile-response");typeof R=="string"&&R&&(_.turnstile_token=R);let I=Array.from(e.querySelectorAll('button[type="submit"], button:not([type]), input[type="submit"]'));m=!0;for(let u of I)u.disabled=!0,u.setAttribute("aria-busy","true");try{let u=await pe(d,_);if(u.ok&&u.next){let C=le(u.next);i.setAttribute("role","status"),i.setAttribute("aria-live","polite"),i.setAttribute("data-state",u.next),y(i,C.text,void 0,!0),e.reset()}else i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state",u.error||"error"),y(i,x(u.error,u.retry_after),u.challenge_url,u.error!=="invalid_email"),u.error==="invalid_email"&&c&&(c.setAttribute("aria-invalid","true"),c.hasAttribute("aria-describedby")||c.setAttribute("aria-describedby",i.id),c.focus())}catch{i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","network_error"),y(i,x("network_error"),void 0,!0)}finally{m=!1;for(let u of I)u.disabled=!1,u.removeAttribute("aria-busy")}})}function V(){document.querySelectorAll("[data-bydel-form]").forEach(Ae),document.querySelectorAll("form[data-bydel]").forEach(e=>{e instanceof HTMLFormElement&&Ce(e)})}typeof document<"u"&&(document.readyState==="loading"?document.addEventListener("DOMContentLoaded",V,{once:!0}):V(),typeof MutationObserver<"u"&&document.documentElement&&new MutationObserver(V).observe(document.documentElement,{childList:!0,subtree:!0}));})();
