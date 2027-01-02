"""Local timings only. Never log a description, candidate, credential or browser string."""

INSTALL = """() => {
  if (window.__meetingTimes) { window.__meetingTimes.length = 0; return; }
  const times = window.__meetingTimes = [];
  let seq = 0;
  const seen = new WeakSet();
  const pc = RTCPeerConnection.prototype;
  const setLocal = pc.setLocalDescription;
  pc.setLocalDescription = function(...args) {
    if (!seen.has(this)) {
      seen.add(this);
      const id = ++seq;
      const note = name => times.push([Date.now(), id, name]);
      note(this.getConfiguration().iceTransportPolicy === 'relay' ? 'relay' : 'direct');
      this.addEventListener('icegatheringstatechange', () => note(this.iceGatheringState));
      this.addEventListener('connectionstatechange', () => note(this.connectionState));
    }
    return setLocal.apply(this, args);
  };
  const devices = navigator.mediaDevices;
  const get = devices.getUserMedia.bind(devices);
  devices.getUserMedia = function(constraints) {
    if (constraints?.audio) times.push([Date.now(), 0, 'mic']);
    return get(constraints);
  };
}"""

STATES = {"relay", "direct", "gathering", "complete", "connecting", "connected",
          "disconnected", "failed", "closed", "mic"}
OPS = {"renew", "join", "post_offer", "post_answer", "poll_offers", "poll_answers"}


def report(label, events, pages):
    online = next(e["time"] for e in events if e["name"] == "online")
    offline = next(e["time"] for e in events if e["name"] == "offline")
    reopened = False
    for side in "AB":
        rows = [(e["time"] - online, 0, e["op"]) for e in events
                if e["name"] == "wire" and e["side"] == side and e["op"] in OPS and e["time"] >= online]
        for at, index, state in pages[side].evaluate("window.__meetingTimes"):
            if type(at) is int and type(index) is int and state in STATES and at >= offline:
                rows.append((at - online, index, state))
                reopened |= state == "mic"
        print(label, side, "ms", " ".join(f"{ms}:{index}:{op}" for ms, index, op in sorted(rows)), flush=True)
    if reopened:
        raise AssertionError("Unexpected microphone request during recovery")
