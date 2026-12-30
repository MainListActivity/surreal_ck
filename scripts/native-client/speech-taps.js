// Only on the dedicated two-person workspace in the disposable browser.
// Do not export session descriptions, addresses, device names or track IDs.
if (location.origin === "https://l.maplayer.top") {
  const pcs = [];
  window.mediaStates = [];
  const Original = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Original {
    constructor(...args) {
      super(...args);
      const index = pcs.push(this)-1;
      const report = () => window.mediaStates.push({time: Date.now(), index, state:this.connectionState, route:this.getConfiguration().iceTransportPolicy});
      report();
      this.addEventListener("connectionstatechange", report);
    }
  };
  const fields = ["packetsLost","packetsReceived","packetsSent","bytesSent","bytesReceived","concealedSamples","silentConcealedSamples","concealmentEvents","totalSamplesReceived","jitter","jitterBufferDelay","jitterBufferEmittedCount","totalAudioEnergy","totalSamplesDuration","insertedSamplesForDeceleration","removedSamplesForAcceleration"];
  async function stats() {
    const out = [];
    for (const [index,pc] of pcs.entries()) {
      if (pc.connectionState === "closed") continue;
      for (const r of (await pc.getStats()).values()) {
        if (r.kind !== "audio" || !["outbound-rtp","inbound-rtp","remote-inbound-rtp","media-source"].includes(r.type)) continue;
        const item={index,type:r.type,state:pc.connectionState};
        for (const key of fields) if (Number.isFinite(r[key])) item[key]=r[key];
        out.push(item);
      }
    }
    return out;
  }
  let c, taps;
  window.startTrace = async () => {
    c = new AudioContext({sampleRate:48000});
    await c.resume();
    taps = ["getSenders","getReceivers"].map(method=>{
      const tap=c.createScriptProcessor(2048,1,1), samples=[];
      const bus=c.createGain();
      let current=null, source=null;
      const update=()=>{
        const pc=pcs.slice().reverse().find(p=>p.connectionState!=="closed" && p.connectionState!=="failed");
        const track=pc?.[method]().map(t=>t.track).find(t=>t?.kind==="audio" && t.readyState==="live") ?? null;
        if (track===current) return;
        source?.disconnect();
        current=track;
        source=track ? c.createMediaStreamSource(new MediaStream([track])) : null;
        source?.connect(bus);
      };
      update();
      const timer=setInterval(update,100);
      tap.onaudioprocess=e=>samples.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      bus.connect(tap);tap.connect(c.destination);
      return ()=>{ clearInterval(timer);tap.disconnect();source?.disconnect();return samples; };
    });
    return {time:Date.now(),stats:await stats()};
  };
  window.stopTrace = async () => {
    const time=Date.now(), arrays=taps.map(stop=>stop()), rows=await stats();
    await c.close();
    const audio=arrays.map(blocks=>{
      const parts=[];
      for(const block of blocks){
        const bytes=new Uint8Array(Int16Array.from(block,x=>Math.max(-32768,Math.min(32767,Math.round(x*32767)))).buffer);
        parts.push(String.fromCharCode(...bytes));
      }
      return btoa(parts.join(""));
    });
    return {time,stats:rows,audio};
  };
}
