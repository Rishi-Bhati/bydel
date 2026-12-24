"use strict";(()=>{function V(){return window.turnstile}var ae="__BYDEL_PROJECT_URL__",ge=/^#[0-9a-f]{6}$/i,_e=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,ve=`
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
`,B=new WeakSet,se=new Map,z=null,ye=0;function O(e){return e.replace(/\/+$/,"")}function ke(){if(/^https?:\/\//i.test(ae))return O(ae);let e=document.currentScript,t=e?[e]:Array.from(document.scripts);for(let r=t.length-1;r>=0;r--){let a=t[r]?.src||"",l=a.indexOf("/embed/v1.js");if(l>0)return O(a.slice(0,l))}return""}var xe=ke();function de(e){let t=e.getAttribute("data-project-url")||e.getAttribute("data-bydel-url");if(t){let r=G(t.trim());if(r)return O(r)}if(e.tagName==="FORM"){let r=e.getAttribute("action");if(r)try{let a=new URL(r,location.href).toString(),l=/^(.*?)\/v1\/subscribe\/?$/.exec(a);if(l?.[1]){let f=G(l[1]);if(f)return O(f)}}catch{}}return xe}function G(e){if(!e)return null;try{let t=new URL(e);return t.protocol==="https:"||t.protocol==="http:"?t.toString():null}catch{return null}}function we(e,t){if(!e||!t)return null;try{let r=new URL(e),a=new URL(t);if(r.username||r.password||r.origin!==a.origin)return null;if(r.protocol==="https:")return r.toString();if(r.protocol==="http:"){let l=r.hostname.toLowerCase();return l==="localhost"||l==="127.0.0.1"||l==="[::1]"?r.toString():null}return null}catch{return null}}function ue(e){let t=e.trim();return t.length>0&&t.length<=254&&!/[\r\n]/.test(t)&&_e.test(t)}function x(e,t){switch(e){case"invalid_email":return"Please enter a valid email address.";case"signup_closed":return"New subscriptions are closed right now.";case"challenge_required":return"Verification is required to finish subscribing.";case"origin_not_allowed":return"This website is not allowed to submit signups for this project.";case"invalid_channel":return"Please choose an available channel.";case"invalid_topics":return"One or more selected topics are not available.";case"rate_limited":case"too_many_requests":return t?`Too many attempts. Please wait ${t} seconds and try again.`:"Too many attempts. Please try again in a few minutes.";case"project_paused":return"Subscriptions are temporarily paused.";default:return"Could not subscribe right now. Please try again."}}function Ae(e){let t=se.get(e);if(t)return t;let r=fetch(`${e}/v1/config`,{method:"GET",headers:{Accept:"application/json"},credentials:"omit"}).then(async a=>{let l=await a.json().catch(()=>null);if(!a.ok||!l?.ok)throw new Error(l?.error||`http_${a.status}`);return l});return se.set(e,r),r}function pe(e,t){return fetch(e,{method:"POST",headers:{"Content-Type":"application/json; charset=utf-8",Accept:"application/json"},credentials:"omit",body:JSON.stringify(t)}).then(async r=>{let a=await r.json().catch(()=>null);return!a||typeof a.ok!="boolean"?{ok:!1,error:`http_${r.status}`}:a})}function Ce(){return V()?Promise.resolve():z||(z=new Promise((e,t)=>{let r=document.createElement("script");r.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",r.async=!0,r.defer=!0,r.onload=()=>e(),r.onerror=()=>t(new Error("turnstile_load_failed")),document.head.appendChild(r)}),z)}function n(e,t,r){let a=document.createElement(e);if(t)for(let[l,f]of Object.entries(t))a.setAttribute(l,f);return r!==void 0&&(a.textContent=r),a}function oe(){let e="http://www.w3.org/2000/svg",t=document.createElementNS(e,"svg");t.setAttribute("viewBox","0 0 30 14"),t.setAttribute("class","blip"),t.setAttribute("aria-hidden","true");let r=document.createElementNS(e,"path");r.setAttribute("d","M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5"),r.setAttribute("fill","none"),r.setAttribute("stroke","currentColor"),r.setAttribute("stroke-width","1.5"),r.setAttribute("stroke-linecap","round"),r.setAttribute("stroke-linejoin","round");let a=document.createElementNS(e,"circle");return a.setAttribute("cx","25.5"),a.setAttribute("cy","8"),a.setAttribute("r","1.9"),a.setAttribute("fill","currentColor"),t.append(r,a),t}function y(e,t,r,a=!1,l){e.replaceChildren(),e.appendChild(document.createTextNode(t));let f=we(r,l);if(f){e.appendChild(document.createTextNode(" "));let b=n("a",{href:f,target:"_blank",rel:"noopener noreferrer"},"Complete verification");e.appendChild(b)}a&&e.focus()}function Ee(e){if(B.has(e)||e.shadowRoot)return;B.add(e);let t=e.attachShadow({mode:"open"}),r=n("style");r.textContent=ve;let a=(e.getAttribute("data-theme")||"auto").toLowerCase(),f=n("div",{class:`root ${a==="light"?"theme-light":a==="dark"?"theme-dark":"theme-auto"}`,part:"root"}),b=n("div",{class:"card",part:"card","aria-busy":"true"});b.appendChild(n("p",{class:"desc",role:"status"},"Loading signup form\u2026")),f.appendChild(b),t.append(r,f);let h=de(e);if(!h){b.removeAttribute("aria-busy");let i=n("div",{class:"alert",role:"alert"});y(i,"Missing Bydel project URL."),b.replaceChildren(i);return}Ae(h).then(i=>{b.removeAttribute("aria-busy");let d=i.project?.brand?.accent;d&&ge.test(d)&&f.style.setProperty("--_brand-accent",d);let o=i.texts||{},w=i.project?.brand?.wordmark||i.project?.name||"Bydel",_=e.getAttribute("data-brand")==="off",M=e.getAttribute("data-name")==="off",R=e.getAttribute("data-topics")==="off",A=e.getAttribute("data-channel")||e.getAttribute("data-channels"),j=A==="off",I=e.getAttribute("data-platform")||"website",u=e.getAttribute("data-source")||"website",C=[];if(!_){let s=n("div",{class:"brand"});s.append(oe(),n("span",void 0,w)),C.push(s)}if(i.project?.public_signup===!1){C.push(n("h2",{class:"title"},o.closed_heading||"Signups are closed"),n("p",{class:"desc"},o.closed_body||"New subscriptions are not open right now.")),b.replaceChildren(...C);return}let Y="bydel-h",J="bydel-d",U="bydel-err",be=n("h2",{class:"title",id:Y},o.prompt_heading||"Stay up to date"),fe=n("p",{class:"desc",id:J},o.prompt_body||"Get release notes and occasional news."),g=n("form",{novalidate:"","aria-labelledby":Y,"aria-describedby":J}),S=n("div",{class:"alert",id:U,role:"alert","aria-live":"assertive",tabindex:"-1"});g.appendChild(S);let $=n("div",{class:"field"});$.appendChild(n("label",{class:"label",for:"bydel-email"},o.email_label||"Email"));let k=n("input",{class:"input",id:"bydel-email",name:"email",type:"email",required:"",maxlength:"254",autocomplete:"email",placeholder:"you@example.com"});$.appendChild(k),g.appendChild($);let P=null;if(!M){let s=n("div",{class:"field"}),p=n("label",{class:"label",for:"bydel-name"},`${o.name_label||"Name"} `);p.appendChild(n("span",{class:"opt"},"(optional)")),P=n("input",{class:"input",id:"bydel-name",name:"name",type:"text",maxlength:"100",autocomplete:"name"}),s.append(p,P),g.appendChild(s)}let T=i.channels||[],W=!j&&(T.length>1||T.some(s=>s.beta)),N=T.find(s=>s.default)?.id||T[0]?.id||"";if(A&&A!=="off"&&T.some(s=>s.id===A)&&(N=A),W){let s=n("fieldset",{class:"fieldset"});s.appendChild(n("legend",{class:"legend"},o.channel_label||"Channel"));for(let p of T){let m=n("label",{class:"choice"}),c=n("input",{type:"radio",name:"channel",value:p.id});p.id===N&&(c.checked=!0);let v=n("span",{class:"choice-text"},p.label);m.append(c,v),s.appendChild(m)}g.appendChild(s)}let X=i.topics||[],Q=!R&&X.length>0;if(Q){let s=n("fieldset",{class:"fieldset"});s.appendChild(n("legend",{class:"legend"},o.topics_label||"Topics"));for(let p of X){let m=n("label",{class:"choice"}),c=n("input",{type:"checkbox",name:"topics",value:p.id});c.checked=!0;let v=n("span",{class:"choice-text"},p.label);p.description&&v.appendChild(n("span",{class:"choice-desc"},p.description)),m.append(c,v),s.appendChild(m)}g.appendChild(s)}let Z=n("input",{class:"hp",type:"text",name:"hp",tabindex:"-1","aria-hidden":"true",autocomplete:"off"});g.appendChild(Z);let L="",q=null,ee=i.turnstile?.mode&&i.turnstile.mode!=="off"?i.turnstile.site_key:null;if(ee){let s=n("div",{class:"turnstile"});s.appendChild(n("slot",{name:"turnstile"})),g.appendChild(s);let p=n("div",{slot:"turnstile"});e.appendChild(p),Ce().then(()=>{let m=V();m&&(q=m.render(p,{sitekey:ee,theme:a==="light"||a==="dark"?a:"auto",callback:c=>{L=c},"expired-callback":()=>{L=""},"error-callback":()=>{L=""}}))}).catch(()=>{})}let te=n("div",{class:"actions"}),ne=o.subscribe_button||"Subscribe",E=n("button",{class:"btn",type:"submit"},ne);te.appendChild(E),g.appendChild(te);let me=Date.now(),he=performance.now(),F=!1;g.addEventListener("submit",async s=>{if(s.preventDefault(),F)return;S.textContent="",k.removeAttribute("aria-invalid"),k.removeAttribute("aria-describedby");let p=k.value.trim();if(!ue(p)){k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",U),y(S,x("invalid_email")),k.focus();return}let m={email:p,platform:I,source:u,hp:Z.value,started_at:me,elapsed_ms:Math.round(performance.now()-he)};if(P&&P.value.trim()&&(m.name=P.value.trim()),W){let c=g.querySelector('input[name="channel"]:checked');c&&(m.channel=c.value)}else N&&(m.channel=N);Q&&(m.topics=Array.from(g.querySelectorAll('input[name="topics"]:checked')).map(c=>c.value)),L&&(m.turnstile_token=L),F=!0,E.disabled=!0,E.setAttribute("aria-busy","true"),E.textContent="Subscribing\u2026";try{let c=await pe(`${h}/v1/subscribe`,m);if(c.ok){let v=c.next==="done",H=n("div",{class:"status",role:"status","aria-live":"polite",tabindex:"-1"});H.appendChild(n("span",{class:"badge"},v?"Subscribed":"Confirmation sent")),H.appendChild(n("h2",{class:"title"},v?o.done_heading||"You're subscribed":o.check_email_heading||"Check your inbox")),H.appendChild(n("p",{class:"desc"},v?o.done_body||"Thanks for signing up.":o.check_email_body||"Click the confirmation link we just sent you."));let D=[];if(!_){let ie=n("div",{class:"brand"});ie.append(oe(),n("span",void 0,w)),D.push(ie)}D.push(H),b.replaceChildren(...D),H.focus()}else{let v=V();q&&v?.reset&&(L="",v.reset(q)),c.error==="invalid_email"?(k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",U),y(S,x(c.error,c.retry_after),c.challenge_url,!1,h),k.focus()):y(S,x(c.error,c.retry_after),c.challenge_url,!0,h)}}catch{y(S,x("network_error"),void 0,!0)}finally{F=!1,E.isConnected&&(E.disabled=!1,E.removeAttribute("aria-busy"),E.textContent=ne)}}),C.push(be,fe,g);let re=G(i.project?.brand?.privacy_url);if(re){let s=n("div",{class:"foot"});s.appendChild(n("span",void 0,"Sent with Bydel")),s.appendChild(n("a",{href:re,target:"_blank",rel:"noopener noreferrer"},"Privacy")),C.push(s)}b.replaceChildren(...C)}).catch(i=>{b.removeAttribute("aria-busy");let d=i instanceof Error?i.message:void 0,o=n("div",{class:"alert",role:"alert"});y(o,x(d));let w=n("p",{class:"desc"}),_=n("a",{href:`${h}/subscribe`,target:"_blank",rel:"noopener noreferrer"},"Open signup page");w.appendChild(_),b.replaceChildren(o,w)})}function le(e){return e==="check_email"?{ok:!0,text:"Check your inbox \u2014 click the confirmation link we just sent you."}:e==="done"?{ok:!0,text:"You're subscribed \u2014 thanks for signing up."}:{ok:!1,text:x(e)}}function ce(e){let t=e.querySelector("[data-bydel-status]");return t||(t=n("div",{"data-bydel-status":"",tabindex:"-1"}),e.appendChild(t)),t.id||(t.id=`bydel-status-${++ye}`),t.hasAttribute("tabindex")||t.setAttribute("tabindex","-1"),t}function Se(e){if(B.has(e))return;B.add(e);let t=Date.now(),r=de(e),a=e.getAttribute("action"),l=a&&/\/v1\/subscribe\/?$/.test(a)?new URL(a,location.href).toString():r?`${r}/v1/subscribe`:"";l&&(e.noValidate=!0);let f=new URLSearchParams(location.search).get("bydel");if(f){let h=ce(e),i=le(f);h.setAttribute("role",i.ok?"status":"alert"),h.setAttribute("aria-live",i.ok?"polite":"assertive"),h.setAttribute("data-state",f),y(h,i.text)}let b=!1;e.addEventListener("submit",async h=>{if(!l||(h.preventDefault(),b))return;let i=ce(e),d=e.querySelector('input[name="email"]');d&&(d.removeAttribute("aria-invalid"),d.getAttribute("aria-describedby")===i.id&&d.removeAttribute("aria-describedby"));let o=new FormData(e),w=String(o.get("email")||"").trim();if(!ue(w)){i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","invalid_email"),y(i,x("invalid_email")),d?(d.setAttribute("aria-invalid","true"),d.hasAttribute("aria-describedby")||d.setAttribute("aria-describedby",i.id),d.focus()):i.focus();return}let _={email:w,platform:String(o.get("platform")||"website"),source:String(o.get("source")||"website"),started_at:t,elapsed_ms:Math.round(performance.now())},M=o.get("name");typeof M=="string"&&M.trim()&&(_.name=M.trim());let R=o.get("channel");typeof R=="string"&&R.trim()&&(_.channel=R.trim()),e.querySelector('[name="topics"]')&&(_.topics=o.getAll("topics").map(String));let A=o.get("hp");typeof A=="string"&&(_.hp=A);let j=o.get("turnstile_token")||o.get("cf-turnstile-response");typeof j=="string"&&j&&(_.turnstile_token=j);let I=Array.from(e.querySelectorAll('button[type="submit"], button:not([type]), input[type="submit"]'));b=!0;for(let u of I)u.disabled=!0,u.setAttribute("aria-busy","true");try{let u=await pe(l,_);if(u.ok&&u.next){let C=le(u.next);i.setAttribute("role","status"),i.setAttribute("aria-live","polite"),i.setAttribute("data-state",u.next),y(i,C.text,void 0,!0),e.reset()}else i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state",u.error||"error"),y(i,x(u.error,u.retry_after),u.challenge_url,u.error!=="invalid_email",l),u.error==="invalid_email"&&d&&(d.setAttribute("aria-invalid","true"),d.hasAttribute("aria-describedby")||d.setAttribute("aria-describedby",i.id),d.focus())}catch{i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","network_error"),y(i,x("network_error"),void 0,!0)}finally{b=!1;for(let u of I)u.disabled=!1,u.removeAttribute("aria-busy")}})}function K(){document.querySelectorAll("[data-bydel-form]").forEach(Ee),document.querySelectorAll("form[data-bydel]").forEach(e=>{e instanceof HTMLFormElement&&Se(e)})}typeof document<"u"&&(document.readyState==="loading"?document.addEventListener("DOMContentLoaded",K,{once:!0}):K(),typeof MutationObserver<"u"&&document.documentElement&&new MutationObserver(K).observe(document.documentElement,{childList:!0,subtree:!0}));})();
