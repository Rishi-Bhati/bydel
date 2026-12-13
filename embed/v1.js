"use strict";(()=>{function G(){return window.turnstile}var re="__BYDEL_PROJECT_URL__",he=/^#[0-9a-f]{6}$/i,ge=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,_e=`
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
.input:focus-visible, .btn:focus-visible, a:focus-visible, input:focus-visible {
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
.alert:empty { display: none; }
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
`,B=new WeakSet,ae=new Map,z=null;function O(e){return e.replace(/\/+$/,"")}function ve(){if(/^https?:\/\//i.test(re))return O(re);let e=document.currentScript,n=e?[e]:Array.from(document.scripts);for(let r=n.length-1;r>=0;r--){let a=n[r]?.src||"",c=a.indexOf("/embed/v1.js");if(c>0)return O(a.slice(0,c))}return""}var ye=ve();function ce(e){let n=e.getAttribute("data-project-url")||e.getAttribute("data-bydel-url");if(n)return O(n.trim());if(e.tagName==="FORM"){let r=e.getAttribute("action");if(r)try{let a=new URL(r,location.href).toString(),c=/^(.*?)\/v1\/subscribe\/?$/.exec(a);if(c?.[1])return O(c[1])}catch{}}return ye}function de(e){if(!e)return null;try{let n=new URL(e);return n.protocol==="https:"||n.protocol==="http:"?n.toString():null}catch{return null}}function ue(e){let n=e.trim();return n.length>0&&n.length<=254&&!/[\r\n]/.test(n)&&ge.test(n)}function x(e,n){switch(e){case"invalid_email":return"Please enter a valid email address.";case"signup_closed":return"New subscriptions are closed right now.";case"challenge_required":return"Verification is required to finish subscribing.";case"origin_not_allowed":return"This website is not allowed to submit signups for this project.";case"invalid_channel":return"Please choose an available channel.";case"invalid_topics":return"One or more selected topics are not available.";case"rate_limited":case"too_many_requests":return n?`Too many attempts. Please wait ${n} seconds and try again.`:"Too many attempts. Please try again in a few minutes.";case"project_paused":return"Subscriptions are temporarily paused.";default:return"Could not subscribe right now. Please try again."}}function ke(e){let n=ae.get(e);if(n)return n;let r=fetch(`${e}/v1/config`,{method:"GET",headers:{Accept:"application/json"},credentials:"omit"}).then(async a=>{let c=await a.json().catch(()=>null);if(!a.ok||!c?.ok)throw new Error(c?.error||`http_${a.status}`);return c});return ae.set(e,r),r}function pe(e,n){return fetch(e,{method:"POST",headers:{"Content-Type":"application/json; charset=utf-8",Accept:"application/json"},credentials:"omit",body:JSON.stringify(n)}).then(async r=>{let a=await r.json().catch(()=>null);return!a||typeof a.ok!="boolean"?{ok:!1,error:`http_${r.status}`}:a})}function xe(){return G()?Promise.resolve():z||(z=new Promise((e,n)=>{let r=document.createElement("script");r.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",r.async=!0,r.defer=!0,r.onload=()=>e(),r.onerror=()=>n(new Error("turnstile_load_failed")),document.head.appendChild(r)}),z)}function t(e,n,r){let a=document.createElement(e);if(n)for(let[c,h]of Object.entries(n))a.setAttribute(c,h);return r!==void 0&&(a.textContent=r),a}function oe(){let e="http://www.w3.org/2000/svg",n=document.createElementNS(e,"svg");n.setAttribute("viewBox","0 0 30 14"),n.setAttribute("class","blip"),n.setAttribute("aria-hidden","true");let r=document.createElementNS(e,"path");r.setAttribute("d","M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5"),r.setAttribute("fill","none"),r.setAttribute("stroke","currentColor"),r.setAttribute("stroke-width","1.5"),r.setAttribute("stroke-linecap","round"),r.setAttribute("stroke-linejoin","round");let a=document.createElementNS(e,"circle");return a.setAttribute("cx","25.5"),a.setAttribute("cy","8"),a.setAttribute("r","1.9"),a.setAttribute("fill","currentColor"),n.append(r,a),n}function y(e,n,r,a=!1){e.replaceChildren(),e.appendChild(document.createTextNode(n));let c=de(r);if(c){e.appendChild(document.createTextNode(" "));let h=t("a",{href:c,target:"_blank",rel:"noopener noreferrer"},"Complete verification");e.appendChild(h)}a&&e.focus()}function we(e){if(B.has(e)||e.shadowRoot)return;B.add(e);let n=e.attachShadow({mode:"open"}),r=t("style");r.textContent=_e;let a=(e.getAttribute("data-theme")||"auto").toLowerCase(),h=t("div",{class:`root ${a==="light"?"theme-light":a==="dark"?"theme-dark":"theme-auto"}`,part:"root"}),b=t("div",{class:"card",part:"card","aria-busy":"true"});b.appendChild(t("p",{class:"desc",role:"status"},"Loading signup form\u2026")),h.appendChild(b),n.append(r,h);let g=ce(e);if(!g){b.removeAttribute("aria-busy");let i=t("div",{class:"alert",role:"alert"});y(i,"Missing Bydel project URL."),b.replaceChildren(i);return}ke(g).then(i=>{b.removeAttribute("aria-busy");let f=i.project?.brand?.accent;f&&he.test(f)&&h.style.setProperty("--_brand-accent",f);let s=i.texts||{},w=i.project?.brand?.wordmark||i.project?.name||"Bydel",_=e.getAttribute("data-brand")==="off",M=e.getAttribute("data-name")==="off",j=e.getAttribute("data-topics")==="off",A=e.getAttribute("data-channel")||e.getAttribute("data-channels"),R=A==="off",I=e.getAttribute("data-platform")||"website",d=e.getAttribute("data-source")||"website",C=[];if(!_){let o=t("div",{class:"brand"});o.append(oe(),t("span",void 0,w)),C.push(o)}if(i.project?.public_signup===!1){C.push(t("h2",{class:"title"},s.closed_heading||"Signups are closed"),t("p",{class:"desc"},s.closed_body||"New subscriptions are not open right now.")),b.replaceChildren(...C);return}let V="bydel-h",Y="bydel-d",$="bydel-err",be=t("h2",{class:"title",id:V},s.prompt_heading||"Stay up to date"),fe=t("p",{class:"desc",id:Y},s.prompt_body||"Get release notes and occasional news."),m=t("form",{novalidate:"","aria-labelledby":V,"aria-describedby":Y}),S=t("div",{class:"alert",id:$,role:"alert","aria-live":"assertive",tabindex:"-1"});m.appendChild(S);let U=t("div",{class:"field"});U.appendChild(t("label",{class:"label",for:"bydel-email"},s.email_label||"Email"));let k=t("input",{class:"input",id:"bydel-email",name:"email",type:"email",required:"",maxlength:"254",autocomplete:"email",placeholder:"you@example.com"});U.appendChild(k),m.appendChild(U);let P=null;if(!M){let o=t("div",{class:"field"}),u=t("label",{class:"label",for:"bydel-name"},`${s.name_label||"Name"} `);u.appendChild(t("span",{class:"opt"},"(optional)")),P=t("input",{class:"input",id:"bydel-name",name:"name",type:"text",maxlength:"100",autocomplete:"name"}),o.append(u,P),m.appendChild(o)}let T=i.channels||[],J=!R&&(T.length>1||T.some(o=>o.beta)),N=T.find(o=>o.default)?.id||T[0]?.id||"";if(A&&A!=="off"&&T.some(o=>o.id===A)&&(N=A),J){let o=t("fieldset",{class:"fieldset"});o.appendChild(t("legend",{class:"legend"},s.channel_label||"Channel"));for(let u of T){let p=t("label",{class:"choice"}),l=t("input",{type:"radio",name:"channel",value:u.id});u.id===N&&(l.checked=!0);let v=t("span",{class:"choice-text"},u.label);p.append(l,v),o.appendChild(p)}m.appendChild(o)}let W=i.topics||[],X=!j&&W.length>0;if(X){let o=t("fieldset",{class:"fieldset"});o.appendChild(t("legend",{class:"legend"},s.topics_label||"Topics"));for(let u of W){let p=t("label",{class:"choice"}),l=t("input",{type:"checkbox",name:"topics",value:u.id});l.checked=!0;let v=t("span",{class:"choice-text"},u.label);u.description&&v.appendChild(t("span",{class:"choice-desc"},u.description)),p.append(l,v),o.appendChild(p)}m.appendChild(o)}let Q=t("input",{class:"hp",type:"text",name:"hp",tabindex:"-1","aria-hidden":"true",autocomplete:"off"});m.appendChild(Q);let L="",q=null,Z=i.turnstile?.mode&&i.turnstile.mode!=="off"?i.turnstile.site_key:null;if(Z){let o=t("div",{class:"turnstile"});o.appendChild(t("slot",{name:"turnstile"})),m.appendChild(o);let u=t("div",{slot:"turnstile"});e.appendChild(u),xe().then(()=>{let p=G();p&&(q=p.render(u,{sitekey:Z,theme:a==="light"||a==="dark"?a:"auto",callback:l=>{L=l},"expired-callback":()=>{L=""},"error-callback":()=>{L=""}}))}).catch(()=>{})}let ee=t("div",{class:"actions"}),te=s.subscribe_button||"Subscribe",E=t("button",{class:"btn",type:"submit"},te);ee.appendChild(E),m.appendChild(ee);let me=Date.now(),F=!1;m.addEventListener("submit",async o=>{if(o.preventDefault(),F)return;S.textContent="",k.removeAttribute("aria-invalid"),k.removeAttribute("aria-describedby");let u=k.value.trim();if(!ue(u)){k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",$),y(S,x("invalid_email")),k.focus();return}let p={email:u,platform:I,source:d,hp:Q.value,started_at:me};if(P&&P.value.trim()&&(p.name=P.value.trim()),J){let l=m.querySelector('input[name="channel"]:checked');l&&(p.channel=l.value)}else N&&(p.channel=N);X&&(p.topics=Array.from(m.querySelectorAll('input[name="topics"]:checked')).map(l=>l.value)),L&&(p.turnstile_token=L),F=!0,E.disabled=!0,E.setAttribute("aria-busy","true"),E.textContent="Subscribing\u2026";try{let l=await pe(`${g}/v1/subscribe`,p);if(l.ok){let v=l.next==="done",H=t("div",{class:"status",role:"status","aria-live":"polite",tabindex:"-1"});H.appendChild(t("span",{class:"badge"},v?"Subscribed":"Confirmation sent")),H.appendChild(t("h2",{class:"title"},v?s.done_heading||"You're subscribed":s.check_email_heading||"Check your inbox")),H.appendChild(t("p",{class:"desc"},v?s.done_body||"Thanks for signing up.":s.check_email_body||"Click the confirmation link we just sent you."));let D=[];if(!_){let ie=t("div",{class:"brand"});ie.append(oe(),t("span",void 0,w)),D.push(ie)}D.push(H),b.replaceChildren(...D),H.focus()}else{let v=G();q&&v?.reset&&(L="",v.reset(q)),l.error==="invalid_email"?(k.setAttribute("aria-invalid","true"),k.setAttribute("aria-describedby",$),y(S,x(l.error,l.retry_after),l.challenge_url),k.focus()):y(S,x(l.error,l.retry_after),l.challenge_url,!0)}}catch{y(S,x("network_error"),void 0,!0)}finally{F=!1,E.isConnected&&(E.disabled=!1,E.removeAttribute("aria-busy"),E.textContent=te)}}),C.push(be,fe,m);let ne=de(i.project?.brand?.privacy_url);if(ne){let o=t("div",{class:"foot"});o.appendChild(t("span",void 0,"Sent with Bydel")),o.appendChild(t("a",{href:ne,target:"_blank",rel:"noopener noreferrer"},"Privacy")),C.push(o)}b.replaceChildren(...C)}).catch(i=>{b.removeAttribute("aria-busy");let f=i instanceof Error?i.message:void 0,s=t("div",{class:"alert",role:"alert"});y(s,x(f));let w=t("p",{class:"desc"}),_=t("a",{href:`${g}/subscribe`,target:"_blank",rel:"noopener noreferrer"},"Open signup page");w.appendChild(_),b.replaceChildren(s,w)})}function se(e){return e==="check_email"?{ok:!0,text:"Check your inbox \u2014 click the confirmation link we just sent you."}:e==="done"?{ok:!0,text:"You're subscribed \u2014 thanks for signing up."}:{ok:!1,text:x(e)}}function le(e){let n=e.querySelector("[data-bydel-status]");return n||(n=t("div",{"data-bydel-status":"",tabindex:"-1"}),e.appendChild(n)),n.hasAttribute("tabindex")||n.setAttribute("tabindex","-1"),n}function Ae(e){if(B.has(e))return;B.add(e);let n=Date.now(),r=ce(e),a=e.getAttribute("action"),c=a&&/\/v1\/subscribe\/?$/.test(a)?new URL(a,location.href).toString():r?`${r}/v1/subscribe`:"",h=new URLSearchParams(location.search).get("bydel");if(h){let g=le(e),i=se(h);g.setAttribute("role",i.ok?"status":"alert"),g.setAttribute("aria-live",i.ok?"polite":"assertive"),g.setAttribute("data-state",h),y(g,i.text)}let b=!1;e.addEventListener("submit",async g=>{if(!c||(g.preventDefault(),b))return;let i=le(e),f=e.querySelector('input[name="email"]');f&&f.removeAttribute("aria-invalid");let s=new FormData(e),w=String(s.get("email")||"").trim();if(!ue(w)){i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","invalid_email"),y(i,x("invalid_email")),f?(f.setAttribute("aria-invalid","true"),f.focus()):i.focus();return}let _={email:w,platform:String(s.get("platform")||"website"),source:String(s.get("source")||"website"),started_at:n},M=s.get("name");typeof M=="string"&&M.trim()&&(_.name=M.trim());let j=s.get("channel");typeof j=="string"&&j.trim()&&(_.channel=j.trim()),e.querySelector('[name="topics"]')&&(_.topics=s.getAll("topics").map(String));let A=s.get("hp");typeof A=="string"&&(_.hp=A);let R=s.get("turnstile_token")||s.get("cf-turnstile-response");typeof R=="string"&&R&&(_.turnstile_token=R);let I=Array.from(e.querySelectorAll('button[type="submit"], button:not([type]), input[type="submit"]'));b=!0;for(let d of I)d.disabled=!0,d.setAttribute("aria-busy","true");try{let d=await pe(c,_);if(d.ok&&d.next){let C=se(d.next);i.setAttribute("role","status"),i.setAttribute("aria-live","polite"),i.setAttribute("data-state",d.next),y(i,C.text,void 0,!0),e.reset()}else i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state",d.error||"error"),y(i,x(d.error,d.retry_after),d.challenge_url,d.error!=="invalid_email"),d.error==="invalid_email"&&f&&(f.setAttribute("aria-invalid","true"),f.focus())}catch{i.setAttribute("role","alert"),i.setAttribute("aria-live","assertive"),i.setAttribute("data-state","network_error"),y(i,x("network_error"),void 0,!0)}finally{b=!1;for(let d of I)d.disabled=!1,d.removeAttribute("aria-busy")}})}function K(){document.querySelectorAll("[data-bydel-form]").forEach(we),document.querySelectorAll("form[data-bydel]").forEach(e=>{e instanceof HTMLFormElement&&Ae(e)})}typeof document<"u"&&(document.readyState==="loading"?document.addEventListener("DOMContentLoaded",K,{once:!0}):K(),typeof MutationObserver<"u"&&document.documentElement&&new MutationObserver(K).observe(document.documentElement,{childList:!0,subtree:!0}));})();
