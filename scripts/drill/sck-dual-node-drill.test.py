#!/usr/bin/env python3
"""sck-dual-node-drill 纯函数单测：ws 帧编解码、进程状态判读。

进程编排与真集群动作属于演练机行为，不进 CI——CI 罩住的是
容易悄悄坏掉的协议帧逻辑（v4 对照测量全靠它）。"""

import importlib.util
from pathlib import Path
import socket
import struct
import threading
import unittest

spec = importlib.util.spec_from_file_location(
    "drill", Path(__file__).resolve().parent / "sck-dual-node-drill.py")
drill = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drill)


class WsFrameTest(unittest.TestCase):
    def roundtrip(self, payload):
        """客户端编码帧 → 服务端视角解析（去掩码）→ 应还原。"""
        encoded = drill.ws_encode_text(payload)
        # 头字节：FIN+text
        self.assertEqual(encoded[0], 0x81)
        size = len(payload)
        if size < 126:
            self.assertEqual(encoded[1] & 0x7F, size)
            mask = encoded[2:6]
            masked = encoded[6:]
        elif size < 65536:
            self.assertEqual(encoded[1] & 0x7F, 126)
            self.assertEqual(struct.unpack(">H", encoded[2:4])[0], size)
            mask = encoded[4:8]
            masked = encoded[8:]
        else:
            self.assertEqual(encoded[1] & 0x7F, 127)
            self.assertEqual(struct.unpack(">Q", encoded[2:10])[0], size)
            mask = encoded[10:14]
            masked = encoded[14:]
        self.assertTrue(encoded[1] & 0x80, "客户端帧必须掩码")
        restored = bytes(b ^ mask[i % 4] for i, b in enumerate(masked))
        self.assertEqual(restored, payload)

    def test_small_frame(self):
        self.roundtrip(b'{"id":1}')

    def test_medium_frame(self):
        self.roundtrip(b"x" * 1000)

    def test_large_frame(self):
        self.roundtrip(b"y" * 70000)

    def test_recv_frame_close_raises(self):
        """close 帧必须转 ConnectionError——撤权测量靠这个判断开。"""
        server, client = socket.socketpair()
        # 服务端发 close 帧（0x8，无掩码，空负载）
        server.sendall(bytes([0x88, 0x00]))
        with self.assertRaises(ConnectionError):
            drill.ws_recv_frame(client)
        server.close()
        client.close()

    def test_recv_frame_text_lengths(self):
        """三种长度编码的解析。"""
        for size in (5, 300, 70000):
            server, client = socket.socketpair()
            payload = b"z" * size
            if size < 126:
                header = bytes([0x81, size])
            elif size < 65536:
                header = bytes([0x81, 126]) + struct.pack(">H", size)
            else:
                header = bytes([0x81, 127]) + struct.pack(">Q", size)

            def feed():
                server.sendall(header + payload)
                server.close()

            threading.Thread(target=feed, daemon=True).start()
            opcode, data = drill.ws_recv_frame(client)
            self.assertEqual(opcode, 0x1)
            self.assertEqual(data, payload)
            client.close()

    def test_eof_raises(self):
        server, client = socket.socketpair()
        server.close()
        with self.assertRaises(ConnectionError):
            drill.ws_read_exact(client, 4)
        client.close()


class PortProbeTest(unittest.TestCase):
    def test_port_free_detects_listening(self):
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]
        self.assertFalse(drill.port_free(port))
        listener.close()

    def test_port_free_on_closed(self):
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        self.assertTrue(drill.port_free(port))


if __name__ == "__main__":
    unittest.main()
