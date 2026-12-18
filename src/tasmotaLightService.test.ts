import { EventEmitter } from 'events';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { HomebridgeAPI } from 'homebridge';
import { mockMqttEmitter } from './__mocks__/Mqtt.js';
import { makeMockAPI, mockLog } from './__mocks__/mocks.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

vi.mock('../src/lib/Mqtt.js', async () => {
  const mod = await import('./__mocks__/Mqtt.js');
  return mod;
});

vi.mock('fakegato-history', () => ({ default: () => class FakeGato { } }));

vi.useFakeTimers();

function emitDiscovered(topic: string, config: Record<string, any>) {
  (mockMqttEmitter as EventEmitter).emit('Discovered', topic, config);
  vi.runAllTimers();
}

const base = (id: string, extra: Record<string, unknown>) => ({
  name: `Light ${id}`,
  stat_t: `tele/${id}/STATE`,
  avty_t: `tele/${id}/LWT`,
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  cmd_t: `cmnd/${id}/POWER`,
  pl_on: 'ON',
  pl_off: 'OFF',
  stat_val_tpl: '{{value_json.POWER}}',
  uniq_id: id,
  dev: { ids: [id] },
  tasmotaType: 'light',
  ...extra,
});

describe('Light service', () => {
  let api: HomebridgeAPI;
  let platform: tasmotaPlatform;

  beforeAll(() => {
    mockMqttEmitter.removeAllListeners();
    api = makeMockAPI();
    platform = new tasmotaPlatform(mockLog, { name: 'Tasmota', cleanup: 0, debug: true }, api);
    api.emit('didFinishLaunching');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const svc = (id: string) => platform.services[id]?.service as any;
  const char = (id: string, c: any) => svc(id).getCharacteristic(c);

  test('subscribes to the status and availability topics once', () => {
    const cfg = base('SUB1_LI_1', { bri_cmd_t: 'cmnd/SUB1/Dimmer', bri_scl: 100, bri_val_tpl: '{{value_json.Dimmer}}' });
    emitDiscovered('homeassistant/light/SUB1_LI_1/config', cfg);
    expect(mockMqttEmitter.listenerCount(cfg.stat_t)).toBe(1);
    expect(mockMqttEmitter.listenerCount(cfg.avty_t)).toBe(1);
  });

  describe('brightness_scale', () => {
    const cfg = (id: string, scale?: number) => base(id, {
      bri_cmd_t: `cmnd/${id}/Dimmer`,
      bri_stat_t: `tele/${id}/STATE`,
      bri_val_tpl: '{{value_json.Dimmer}}',
      ...(scale === undefined ? {} : { bri_scl: scale }),
    });

    test('scales incoming brightness from the default 255 to 0-100', () => {
      const c = cfg('SCL1_LI_1');
      emitDiscovered('homeassistant/light/SCL1_LI_1/config', c);
      mockMqttEmitter.emit(c.stat_t, c.stat_t, Buffer.from('{"POWER":"ON","Dimmer":128}'));
      expect(char('SCL1_LI_1', api.hap.Characteristic.Brightness).value).toBe(50);
    });

    test('leaves brightness alone when bri_scl is 100 (Tasmota)', () => {
      const c = cfg('SCL2_LI_1', 100);
      emitDiscovered('homeassistant/light/SCL2_LI_1/config', c);
      mockMqttEmitter.emit(c.stat_t, c.stat_t, Buffer.from('{"POWER":"ON","Dimmer":42}'));
      expect(char('SCL2_LI_1', api.hap.Characteristic.Brightness).value).toBe(42);
    });

    test('scales outgoing brightness back to the device scale', () => {
      const c = cfg('SCL3_LI_1', 255);
      emitDiscovered('homeassistant/light/SCL3_LI_1/config', c);
      const sendSpy = vi.spyOn(mockMqttEmitter, 'sendMessage');
      char('SCL3_LI_1', api.hap.Characteristic.Brightness).emit('set', 50, vi.fn());
      expect(sendSpy).toHaveBeenCalledWith(c.bri_cmd_t, '128');
    });
  });

  test('colour and brightness set together send one HSBColor command with all three new values', async () => {
    const id = 'HSB1_LI_1';
    const c = base(id, {
      bri_cmd_t: `cmnd/${id}/Dimmer`,
      bri_stat_t: `tele/${id}/STATE`,
      bri_scl: 100,
      bri_val_tpl: '{{value_json.Dimmer}}',
      hs_cmd_t: `cmnd/${id}/HSBColor`,
      hs_stat_t: `tele/${id}/STATE`,
      hs_val_tpl: '{{value_json.HSBColor.split(",")[0]}},{{value_json.HSBColor.split(",")[1]}}',
    });
    emitDiscovered(`homeassistant/light/${id}/config`, c);
    char(id, api.hap.Characteristic.Brightness).updateValue(20);
    const sendSpy = vi.spyOn(mockMqttEmitter, 'sendMessage');
    const { Hue, Saturation, Brightness } = api.hap.Characteristic;
    // setValue runs the set handler and, like a HomeKit write, stores the value once it succeeds
    char(id, Hue).setValue(200);
    char(id, Saturation).setValue(80);
    char(id, Brightness).setValue(70);
    await vi.advanceTimersByTimeAsync(200);
    const hsb = sendSpy.mock.calls.filter(([t]) => t === c.hs_cmd_t);
    expect(hsb).toHaveLength(1);
    expect(hsb[0][1]).toBe('200,80,70');
    // the last command on the wire must not be a stale-brightness one
    expect(sendSpy.mock.calls.at(-1)?.[1]).toBe('200,80,70');
  });

  test('a brightness-only change sends Dimmer, so a white light stays white', async () => {
    const id = 'HSB2_LI_1';
    const c = base(id, {
      bri_cmd_t: `cmnd/${id}/Dimmer`,
      bri_scl: 100,
      bri_val_tpl: '{{value_json.Dimmer}}',
      hs_cmd_t: `cmnd/${id}/HSBColor`,
      hs_val_tpl: '{{value_json.HSBColor.split(",")[0]}},{{value_json.HSBColor.split(",")[1]}}',
    });
    emitDiscovered(`homeassistant/light/${id}/config`, c);
    const sendSpy = vi.spyOn(mockMqttEmitter, 'sendMessage');
    char(id, api.hap.Characteristic.Brightness).setValue(40);
    await vi.advanceTimersByTimeAsync(200);
    expect(sendSpy.mock.calls).toEqual([[c.bri_cmd_t, '40']]);
  });
});
