import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
repo = json.loads((ROOT / 'mgu-repo.json').read_text())
entries = {c['id']: c for c in repo['components']}
for name in ('equalizer', 'mgu-equalizer-dsp'):
    assert name in entries, name
app = json.loads((ROOT / 'apps/equalizer/app.json').read_text())
tool = json.loads((ROOT / 'native/equalizer-dsp/component.json').read_text())
assert app['version'] == entries['equalizer']['version'] == '0.4.2'
assert tool['version'] == entries['mgu-equalizer-dsp']['version'] == '0.3.2'
assert entries['equalizer']['requires']['mgu-equalizer-dsp'] == tool['version']
assert entries['mgu_video_hub']['version'] == '0.3.0'
assert entries['mgu_video_hub']['requires']['mgu-equalizer-dsp'] == '0.2.3'
for f in tool['files']:
    assert (ROOT / 'native/equalizer-dsp' / f['path']).is_file(), f
assert 'Group=12202' in (ROOT / 'native/equalizer-dsp/mgu-equalizer-dsp.service').read_text()
# CarPlay live EQ: the filter ships with the service, built from the current sources.
shipped = {f['path']: f['mode'] for f in tool['files']}
assert shipped.get('libmgu_cp_live.so') == '0755' and shipped.get('carplay.js') == '0644'
import hashlib
src = ROOT / 'experiments/carplay_alsa'
for line in (ROOT / 'native/equalizer-dsp/libmgu_cp_live.sources').read_text().splitlines():
    digest, name = line.split()
    assert hashlib.sha256((src / name).read_bytes()).hexdigest() == digest, 'libmgu_cp_live.so is older than ' + name + ': run native/equalizer-dsp/build_carplay_filter.sh'
boot = (ROOT / 'native/equalizer-dsp/mgu-equalizer-carplay-boot.service').read_text()
assert 'Before=carplay.service' in boot and 'After=local-fs.target waze-on-cluster-boot.service' in boot
assert 'ExecStart=-/usr/bin/node /var/opt/mgu-equalizer-dsp/current/carplay.js prepare' in boot and 'Type=oneshot' in boot
assert {'unit': 'mgu-equalizer-carplay-boot.service', 'target': 'multi-user.target'} in tool['enable']
assert any(u['name'] == 'mgu-equalizer-carplay-boot.service' for u in tool['units'])
# / is read-only on the MGU: the Store (mgu-deploy) installs the CarPlay drop-in, carplay.js never writes /etc.
assert tool['dropins'] == [{'unit': 'carplay.service', 'name': '60-mgu-equalizer.conf', 'from': 'carplay-dropin.conf'}]
dropin = (ROOT / 'native/equalizer-dsp/carplay-dropin.conf').read_text()
assert 'SuccessExitStatus=SIGKILL' in dropin and 'EnvironmentFile=-/run/mgu-equalizer-carplay/carplay.env' in dropin
assert "dropinDir: '/etc/systemd/system/carplay.service.d'" in (ROOT / 'native/equalizer-dsp/carplay.js').read_text()
server = (ROOT / 'native/equalizer-dsp/server.js').read_text()
assert '/var/opt/mgu-equalizer-dsp/current/libmgu_cp_live.so' in server
assert (ROOT / 'kit/runtime/dsp-client.js').is_file()
assert (ROOT / 'apps/equalizer/test_music.js').is_file()
assert (ROOT / 'apps/equalizer/music_export.js').is_file()
assert any(b[0] == 'BTN_MUSIC_EXPORT' for b in app['screens'][0]['buttons'])
assert any(b[0] == 'BTN_MUSIC' for b in app['screens'][0]['buttons'])
assert any(b[0] == 'BTN_DSP_ON' for b in app['screens'][0]['buttons'])
assert any(b[0] == 'BTN_BYPASS' for b in app['screens'][0]['buttons'])
diag = json.loads((ROOT / 'apps/mgu_audio_diagnostics/app.json').read_text())
assert diag['version'] == entries['mgu_audio_diagnostics']['version'] == '0.1.3'
assert entries['mgu_audio_diagnostics']['requires']['mgu-equalizer-dsp'] == '0.2.3'
assert {'BTN_BMW_ORIGINAL', 'BTN_BMW_DSP', 'BTN_BMW_STOP'} <= {b[0] for b in app['screens'][0]['buttons']}
sys.path.insert(0, str(ROOT / 'kit/tools'))
from build import build_ui, manifest_for

assert build_ui(app)[3]['MAIN']
assert build_ui(diag)[3]['MAIN']
proxies = manifest_for(app)['proxies']
player = proxies['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer']
assert player['instances'] == 'OapGenericMedia'
assert player['attributes'] == {'currentItemTime': 'r'}
assert set(player['methods']) == {'playFile', 'sendButtonEvent'}
assert player['broadcasts'] == ['playbackErrorEvent']
assert {'getListMainConnections', 'getListMainSources', 'connect', 'disconnect'} <= set(
    proxies['org.genivi.am.commandinterface.CommandControl']['methods'])
print('PASS Store versions, DSP dependencies, socket group, shipped CarPlay filter up to date, generated source manifest and RHMI definitions')
