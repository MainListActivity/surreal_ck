"""Stream signed 48 kHz monitor samples to FLAC; retain only a bounded analysis window in RAM."""
import subprocess
import threading
from collections import deque
import numpy as np
from meeting_audio import rate

class Compressed:
    def __init__(self, path, source):
        self.path = path
        self.encoder = subprocess.Popen(['ffmpeg','-nostdin','-loglevel','error','-f','s16le',
            '-ar',str(rate),'-ac','1','-i','pipe:0','-c:a','flac','-compression_level','3','-y',str(path)],
            stdin=subprocess.PIPE)
        self.reader = subprocess.Popen(source,stdout=subprocess.PIPE)
        self.lock = threading.Lock()
        self.chunks = deque(maxlen=1000)
        self.samples = 0
        self.failure = None
        self.thread = threading.Thread(target=self.pump,daemon=True)
        self.thread.start()

    def pump(self):
        try:
            while chunk:=self.reader.stdout.read(rate//5):
                self.encoder.stdin.write(chunk)
                with self.lock:
                    self.chunks.append(chunk)
                    self.samples += len(chunk)//2
        except Exception as err:
            self.failure = err
        finally:
            self.encoder.stdin.close()

    def poll(self):
        return self.reader.poll() if self.encoder.poll() is None else self.encoder.returncode

    def terminate(self):
        self.reader.terminate()

    def wait(self,timeout):
        self.reader.wait(timeout=timeout)
        self.thread.join(timeout)
        if self.thread.is_alive() or self.failure or self.encoder.wait(timeout=timeout):
            raise RuntimeError('incomplete FLAC')

    def read(self,start=0):
        with self.lock:
            chunks=list(self.chunks)
            n=self.samples
        if start<0:
            start=n+start
        data=np.frombuffer(b''.join(chunks),dtype='<i2')
        if start<0 or start<n-len(data) or start>n:
            raise ValueError('outside retained sample window')
        return data[start-(n-len(data)):]
