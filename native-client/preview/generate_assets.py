"""从已安装的 Lucide 和已确认的浏览器原型导出 NSH 内嵌资源。"""
from pathlib import Path
import base64, json, re, shutil, subprocess
from xml.etree import ElementTree as ET

here = Path(__file__).resolve().parent
web = here.parents[1] / 'web'
out = here / 'assets'
out.mkdir(exist_ok=True)
lucide = web / 'node_modules/@lucide/svelte'
shutil.copyfile(lucide/'LICENSE',out/'Lucide-LICENSE')
for icon in 'message-circle-more video users folder-closed settings search plus phone ellipsis megaphone chevron-right chevron-down pin bell-off smile at-sign image paperclip send download thumbs-up x arrow-left maximize-2 mic mic-off video-off'.split():
    source = (lucide/f'dist/icons/{icon}.svelte').read_text()
    nodes = json.loads(re.search(r'const iconNode = (.*?);',source,re.S)[1])
    svg = ET.fromstring('<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="#484c55" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>')
    ET.register_namespace('', 'http://www.w3.org/2000/svg')
    for tag, attrs in nodes: ET.SubElement(svg,tag,attrs)
    (out/f'{icon}.svg').write_bytes(ET.tostring(svg))
for asset in (web/'src/collaboration/assets').glob('*.webp'):
    data = subprocess.check_output(['convert', str(asset), '-quality','94','jpeg:-'])
    (out/f'{asset.stem}.uri').write_bytes(b'data:image/jpeg;base64,'+base64.b64encode(data)+b'\n')
