#!/usr/bin/env python3
"""Serve a packaged NSH web static site and run a headless Firefox smoke test."""
import argparse
import functools
import json
import mimetypes
import os
import pathlib
import shutil
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service


def run_smoke(site_dir: pathlib.Path, out_dir: pathlib.Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    mimetypes.add_type('application/wasm', '.wasm')
    mimetypes.add_type('application/manifest+json', '.webmanifest')

    http_errors = []

    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, fmt, *args):
            if len(args) >= 2 and str(args[1]) not in ('200', '304'):
                http_errors.append(fmt % args)

    httpd = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(site_dir)))
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{port}/'

    opts = Options()
    opts.add_argument('-headless')
    opts.add_argument('--width=1366')
    opts.add_argument('--height=900')
    binary = shutil.which('firefox-esr') or shutil.which('firefox')
    if binary:
        opts.binary_location = binary
    gecko = shutil.which('geckodriver')
    driver = webdriver.Firefox(service=Service(executable_path=gecko), options=opts) if gecko else webdriver.Firefox(options=opts)
    try:
        driver.set_window_size(1366, 900)
        driver.get(url)
        driver.execute_script("""
            window.__smokeErrs = [];
            const origErr = console.error;
            console.error = function(...a){ window.__smokeErrs.push('console.error: ' + a.join(' ')); origErr.apply(console, a); };
            window.addEventListener('error', e => {
                if (e.message && e.message.includes('ResizeObserver loop')) return;
                window.__smokeErrs.push('error: ' + e.message);
            });
            window.addEventListener('unhandledrejection', e => window.__smokeErrs.push('rejection: ' + e.reason));
        """)

        mounted = False
        for _ in range(60):
            time.sleep(0.5)
            txt = driver.execute_script("return document.body ? document.body.innerText : '';")
            if '产品设计组' in txt:
                mounted = True
                break
        if not mounted:
            driver.save_screenshot(str(out_dir / '00-mount-failed.png'))
            raise RuntimeError('Web app did not mount 产品设计组 within 30s')

        def click_text(label):
            ok = driver.execute_script("""
                const target = arguments[0];
                const els = Array.from(document.querySelectorAll('button, [role="button"], a, div, span, p, label'));
                const matches = els.filter(el => (el.innerText || '').trim() === target);
                matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
                for (const el of matches) {
                    const r = el.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) { el.click(); return true; }
                }
                return false;
            """, label)
            time.sleep(0.5)
            return bool(ok)

        def click_aria(label):
            ok = driver.execute_script("""
                const target = arguments[0];
                for (const el of document.querySelectorAll('[aria-label], [title]')) {
                    if (el.getAttribute('aria-label') === target || el.getAttribute('title') === target) {
                        el.click();
                        return true;
                    }
                }
                return false;
            """, label)
            time.sleep(0.5)
            return bool(ok)

        driver.save_screenshot(str(out_dir / '01-desktop-initial.png'))

        assert click_text('问问吉吉'), 'Failed to open 问问吉吉'
        rect = driver.execute_script("""
            const el = document.querySelector('[data-testid="panel"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {x: r.x, y: r.y, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight};
        """)
        assert rect is not None, 'Dialog panel not found'
        assert rect['x'] > 100 and rect['y'] > 50, f'Dialog not centered: {rect}'
        driver.save_screenshot(str(out_dir / '02-desktop-dialog.png'))
        assert click_text('提取评审待办'), 'Failed to click 提取评审待办'
        assert click_text('插入输入框'), 'Failed to click 插入输入框'
        assert click_text('发送'), 'Failed to click 发送'

        assert click_text('会议'), 'Failed to open 会议'
        driver.save_screenshot(str(out_dir / '03-meeting-page.png'))
        assert click_text('发起会议'), 'Failed to click 发起会议'
        assert click_text('进入预览'), 'Failed to click 进入预览'
        assert click_text('离开'), 'Failed to click 离开'

        assert click_aria('设置'), 'Failed to open 设置'
        assert click_aria('关闭'), 'Failed to close 设置'

        assert click_text('消息'), 'Failed to return to 消息'
        driver.set_window_size(390, 844)
        time.sleep(0.7)
        driver.save_screenshot(str(out_dir / '04-mobile-list.png'))

        js_errors = driver.execute_script('return window.__smokeErrs || [];')
        report = {
            'mounted': mounted,
            'dialog_rect': rect,
            'http_errors': http_errors,
            'js_errors': js_errors,
        }
        (out_dir / 'smoke-report.json').write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        if http_errors:
            raise RuntimeError(f'HTTP errors detected: {http_errors}')
        if js_errors:
            raise RuntimeError(f'JS/WASM errors detected: {js_errors}')
        return report
    finally:
        driver.quit()
        httpd.shutdown()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('site_dir', type=pathlib.Path)
    parser.add_argument('out_dir', type=pathlib.Path)
    args = parser.parse_args()
    report = run_smoke(args.site_dir, args.out_dir)
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
