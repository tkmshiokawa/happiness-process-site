/* Owner-only app sessions. The Google refresh token never enters the web app. */
(function () {
  'use strict';
  const base = 'https://happiness-process-sync.tkm-shiokawa.workers.dev';
  const deviceKey = 'kofuku-owner-session-v2';
  const verifierKey = 'kofuku-oauth-verifier-v2';
  const pairKey = 'kofuku-bot-pair-v2';
  const binary = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  function create() {
    let session = '';
    try { session = localStorage.getItem(deviceKey) || ''; } catch (_) {}
    let socket, waiting = false, retry, onChange;
    async function call(path, data, authenticated = true) {
      const headers = {};
      if (authenticated) headers.Authorization = 'Bearer ' + session;
      if (data !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(base + path, {method:data === undefined ? 'GET' : 'POST',
        headers, body: data === undefined ? undefined : JSON.stringify(data), cache:'no-store',credentials:'omit'});
      const answer = await res.json();
      if (!res.ok) {
        const error = new Error(answer.error || '保存サービスに接続できません。');
        error.status = res.status;
        if (authenticated && [401,428].includes(res.status)) forget();
        throw error;
      }
      return answer;
    }
    function forget() {
      session = '';clearTimeout(retry);
      if (socket) socket.close();
      try {localStorage.removeItem(deviceKey);} catch (_) {}
    }
    async function connect() {
      const verifier=binary(crypto.getRandomValues(new Uint8Array(32)));
      const challenge=binary(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)));
      const result=await call('/auth/start',{challenge},false);
      const target=new URL(result.url);
      if (target.origin!=='https://accounts.google.com') throw Error('Googleの接続先を確認できません。');
      sessionStorage.setItem(verifierKey,verifier);
      location.assign(target.href);
    }
    async function resume() {
      const query = new URLSearchParams(location.search);
      const pair=query.get('pair');
      if (pair && /^[\w-]{16}$/.test(pair)) sessionStorage.setItem(pairKey,pair);
      if ((query.get('state') || '').startsWith('hp2_')) {
        history.replaceState(null,'',location.pathname);
        const verifier=sessionStorage.getItem(verifierKey);sessionStorage.removeItem(verifierKey);
        if (!verifier || !query.has('code')) throw Error('Googleでの接続を完了できませんでした。');
        const answer=await call('/auth/finish',{state:query.get('state'),code:query.get('code'),verifier},false);
        session=answer.session;
        try {localStorage.setItem(deviceKey,session);} catch (_) {}
      } else if (pair) history.replaceState(null,'',location.pathname);
      return !!session;
    }
    async function listen() {
      if (!session || !onChange || waiting || document.hidden || socket?.readyState===1 || socket?.readyState===0) return;
      waiting=true;
      try {
        const {ticket}=await call('/socket-ticket',{});
        if (!session || document.hidden) return;
        socket=new WebSocket(base.replace('https:','wss:')+'/events',['kofuku',ticket]);
        socket.onopen=onChange;
        socket.onmessage=e=>{ if (e.data==='changed') onChange(); };
        socket.onclose=()=>{socket=null;if(session && !document.hidden){clearTimeout(retry);retry=setTimeout(listen,3000);} };
      } catch (_) {
        if(session && !document.hidden){clearTimeout(retry);retry=setTimeout(listen,8000);}
      } finally {waiting=false;}
    }
    document.addEventListener('visibilitychange',()=>{if(document.hidden){if(socket)socket.close();}else listen();});
    window.addEventListener('online',listen);
    const card=document.querySelector('#pairCard');
    const message=document.querySelector('#pairStatus');
    function pairing(ready = false) {
      const code=sessionStorage.getItem(pairKey);
      card.hidden=!code;
      if(!code)return;
      document.querySelector('#pairCode').textContent=code;
      document.querySelector('#pairApprove').disabled=!session || !ready;
      message.textContent=session && ready?'Botに表示されたコードと一致したら接続してください。':'「Googleで記録を開く」で本人確認してから接続してください。';
    }
    document.querySelector('#pairApprove').addEventListener('click',async e=>{
      if (!session || window.top!==window.self) return;
      e.currentTarget.disabled=true;
      try{
        await call('/pair/approve',{code:sessionStorage.getItem(pairKey)});
        sessionStorage.removeItem(pairKey);
        message.textContent='接続を許可しました。Grok Botに戻ってください。';
      }catch(err){message.textContent=err.message;document.querySelector('#pairApprove').disabled=!session;}
    });
    return {connect,resume,pairing,call,active:()=>!!session,subscribe(fn){onChange=fn;listen();}};
  }
  window.KofukuService={create};
})();
