let library;
function loadHls() {
  library ??= new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src=new URL('./hls.min.js',import.meta.url).href;
    script.onload=()=>window.Hls ? resolve(window.Hls) : reject(new Error('播放器加载失败'));
    script.onerror=()=>reject(new Error('播放器加载失败'));
    document.head.append(script);
  }).catch(error=>{library=undefined;throw error});
  return library;
}

export function createPlayer(video,notify) {
  let current;
  let selected;
  const set=(state,message='')=>notify({state,message,channel:selected});
  const clear=(attempt)=>{
    clearTimeout(attempt.wait);
    clearTimeout(attempt.deadline);
    clearTimeout(attempt.slow);
    attempt.wait=undefined;
    attempt.deadline=undefined;
    attempt.slow=undefined;
  };

  function detach() {
    const attempt=current;
    if (!attempt) return;
    current=undefined;
    clear(attempt);
    attempt.events.abort();
    if (attempt.frame!==undefined) video.cancelVideoFrameCallback?.(attempt.frame);
    attempt.hls?.destroy();
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function enter(channel) {
    detach();
    selected=channel;
    if (!channel) return set('idle','选一个频道开始观看');
    if (channel.tvOnly) return set('unsupported','这个频道使用原始媒体流，请在电视播放器观看。');
    return set('idle','点击播放继续收看。');
  }

  async function start(channel=selected,retry=0) {
    detach();
    selected=channel;
    if (!channel || channel.tvOnly) return enter(channel);
    const attempt={events:new AbortController(),playPending:false,started:false};
    current=attempt;
    set('loading','正在连接频道…');
    function fail(message,{transient=false,state='error'}={}) {
      if (current!==attempt) return;
      if (transient && retry===0) return void start(channel,1);
      detach();
      set(state,message);
    }
    function tryPlay() {
      if (current!==attempt || attempt.playPending) return;
      attempt.playPending=true;
      video.play().catch(error=>{
        if (current!==attempt) return;
        if (error.name==='NotAllowedError') {
          clear(attempt);
          set('blocked','浏览器已暂停自动起播，点击播放可继续。');
        } else if (!attempt.hls || error.name!=='NotSupportedError') {
          fail('这个频道暂时无法播放，请重试。',{transient:error.name==='AbortError'});
        }
      }).finally(()=>{attempt.playPending=false});
    }
    const live=()=>{
      if (current!==attempt) return;
      clear(attempt);
      const first=!attempt.started;
      attempt.started=true;
      set('live',first?'频道已开始播放':'正在直播');
    };
    attempt.slow=setTimeout(()=>{if (current===attempt) set('loading','仍在连接频道…');},8000);
    attempt.deadline=setTimeout(()=>fail('频道连接超时，请重试或换台。'),20000);
    const listen=(name,callback)=>video.addEventListener(name,callback,{signal:attempt.events.signal});
    listen('playing',()=>{
      if (attempt.frame!==undefined) video.cancelVideoFrameCallback?.(attempt.frame);
      if (typeof video.requestVideoFrameCallback==='function') attempt.frame=video.requestVideoFrameCallback(live);
      else live();
    });
    const waiting=()=>{
      if (!attempt.started || attempt.wait) return;
      attempt.wait=setTimeout(()=>{
        attempt.wait=undefined;
        if (current===attempt) set('waiting','正在缓冲…');
        if (!attempt.deadline) attempt.deadline=setTimeout(()=>fail('缓冲时间过长，请重试。'),20000);
      },450);
    };
    listen('waiting',waiting);
    listen('stalled',waiting);
    listen('ended',()=>{
      if (current!==attempt) return;
      detach();
      set('paused','节目已结束，可以重新连接。');
    });
    listen('error',()=>{
      if (current!==attempt || attempt.hls) return;
      const code=video.error?.code;
      if (code===3 || code===4) return fail('浏览器无法解码这个频道，可改用电视播放器。',{state:'unsupported'});
      fail('直播暂时中断，请重试。',{transient:code===2});
    });
    try {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src=channel.url;
        tryPlay();
        return;
      }
      const Hls=await loadHls();
      if (current!==attempt) return;
      if (!Hls.isSupported()) return fail('此浏览器不支持网页 HLS 播放，可使用电视播放器。',{state:'unsupported'});
      const hls=new Hls({enableWorker:false,lowLatencyMode:false,maxBufferLength:12,backBufferLength:6});
      attempt.hls=hls;
      hls.on(Hls.Events.MANIFEST_PARSED,tryPlay);
      hls.on(Hls.Events.ERROR,(_name,data)=>{
        if (!data.fatal || current!==attempt) return;
        const code=data.response?.code ?? data.networkDetails?.status;
        if (code===401 || code===403) return fail('应用会话可能已过期，请从应用中心重新打开。',{state:'auth'});
        if (data.type===Hls.ErrorTypes.MEDIA_ERROR) {
          return fail('浏览器无法解码这个频道，可改用电视播放器。',{state:'unsupported'});
        }
        fail('直播暂时无法播放，请重试或换台。',{transient:data.type===Hls.ErrorTypes.NETWORK_ERROR});
      });
      hls.loadSource(channel.url);
      hls.attachMedia(video);
      tryPlay();
    } catch {
      fail('网页播放器暂时无法启动，可稍后重试。');
    }
  }

  return {
    enter,start,
    pause(){
      if (!selected) return;
      detach();
      set('paused','已暂停，继续播放会回到当前直播。');
    },
    stop:detach,
  };
}
