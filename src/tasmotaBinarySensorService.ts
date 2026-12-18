import createDebug from 'debug';
import { CharacteristicValue, PlatformAccessory } from 'homebridge';
import { TasmotaService } from './TasmotaService.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

const debug = createDebug('Tasmota:binarySensor');

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */

export class tasmotaBinarySensorService extends TasmotaService {
  private offTimer?: ReturnType<typeof setTimeout>;

  constructor(
    public readonly platform: tasmotaPlatform,
    public readonly accessory: PlatformAccessory,
    protected readonly uniq_id: string,
  ) {
    super(platform, accessory, uniq_id);
    switch (accessory.context.device[this.uniq_id].dev_cla) {
      case 'doorbell':
      case 'contact':
      case 'door':
        this.platform.log.debug('Creating %s binary sensor %s', accessory.context.device[this.uniq_id].dev_cla, accessory.context.device[this.uniq_id].name);

        this.service = this.accessory.getService(this.uuid) || this.accessory.addService(this.platform.Service.ContactSensor,
          accessory.context.device[this.uniq_id].name, this.uuid);
        this.service.setCharacteristic(this.platform.Characteristic.ConfiguredName, accessory.context.device[this.uniq_id].name);

        if (!this.service.displayName) {
          this.service.setCharacteristic(this.platform.Characteristic.Name, accessory.context.device[this.uniq_id].name);
        }
        this.characteristic = this.service.getCharacteristic(this.platform.Characteristic.ContactSensorState);
        if (this.platform.config.history) {
          switch (accessory.context.device[this.uniq_id].dev_cla) {
            case 'doorbell':
              this.fakegato = 'contact';
              break;
            case 'contact':
            case 'door':
              this.fakegato = 'door'; // saved as { status }
              break;
          }
          if (accessory.context.device[this.uniq_id].dev_cla === 'doorbell') {
            this.service.addOptionalCharacteristic(this.platform.CustomCharacteristics.TimesOpened);
          }
          this.service.addOptionalCharacteristic(this.platform.CustomCharacteristics.LastActivation);
          debug('adding', this.fakegato);
        }
        break;
      case 'motion':
        this.platform.log.debug('Creating %s binary sensor %s', accessory.context.device[this.uniq_id].dev_cla,
          accessory.context.device[this.uniq_id].name);

        this.service = this.accessory.getService(this.uuid) || this.accessory.addService(this.platform.Service.MotionSensor,
          accessory.context.device[this.uniq_id].name, this.uuid);
        this.service.setCharacteristic(this.platform.Characteristic.ConfiguredName, accessory.context.device[this.uniq_id].name);

        if (!this.service.displayName) {
          this.service.setCharacteristic(this.platform.Characteristic.Name, accessory.context.device[this.uniq_id].name);
        }
        this.characteristic = this.service.getCharacteristic(this.platform.Characteristic.MotionDetected);
        if (this.platform.config.history) {
          this.fakegato = 'motion';
          this.service.addOptionalCharacteristic(this.platform.CustomCharacteristics.LastActivation);
          debug('adding', this.fakegato);
        }
        break;
      case 'moisture':
        this.platform.log.debug('Creating %s binary sensor %s', accessory.context.device[this.uniq_id].dev_cla, accessory.context.device[this.uniq_id].name);

        this.service = this.accessory.getService(this.uuid) || this.accessory.addService(this.platform.Service.LeakSensor,
          accessory.context.device[this.uniq_id].name, this.uuid);
        this.service.setCharacteristic(this.platform.Characteristic.ConfiguredName, accessory.context.device[this.uniq_id].name);

        if (!this.service.displayName) {
          this.service.setCharacteristic(this.platform.Characteristic.Name, accessory.context.device[this.uniq_id].name);
        }
        this.characteristic = this.service.getCharacteristic(this.platform.Characteristic.LeakDetected);
        if (this.platform.config.history) {
          // this.fakegato = 'motion';
          this.service.addOptionalCharacteristic(this.platform.CustomCharacteristics.LastActivation);
          // debug('adding', this.fakegato);
        }
        break;
      default:
        this.platform.log.error('Warning: Unhandled Tasmota binary sensor type', accessory.context.device[this.uniq_id].dev_cla);
    }

    this.enableFakegato();

    this.enableStatus();
  }

  statusUpdate(topic: string, message: Buffer) {
    debug('MQTT', topic, message.toString());

    this.accessory.context.timeout = this.platform.autoCleanup(this.accessory);

    try {
      // debug('this.uniq_id', this.uniq_id);
      // debug('val_tpl', this.accessory.context.device[this.uniq_id].val_tpl);
      // debug('message', message.toString());
      let value: CharacteristicValue = message.toString();

      if (this.accessory.context.device[this.uniq_id].val_tpl) {
        value = this.parseValue(this.accessory.context.device[this.uniq_id].val_tpl, message.toString());
      }

      if (this.isMissing(value, topic)) {
        return;
      }
      // debug('value', value, typeof value);
      // debug('device_class', this.device_class);

      // A new message replaces any pending off_delay timer
      this.clearOffTimer();

      const isOn = this.matchesPayload(value, this.accessory.context.device[this.uniq_id].pl_on);
      this.setState(isOn);

      const offDelay = Number(this.accessory.context.device[this.uniq_id].off_delay);
      if (isOn && offDelay > 0) {
        this.offTimer = setTimeout(() => {
          this.offTimer = undefined;
          this.platform.log.debug('off_delay of %s s expired for \'%s\'', offDelay, this.service?.displayName);
          this.setState(false);
        }, offDelay * 1000);
      }
    } catch (err: unknown) {
      this.platform.log.error('ERROR: Message Parse Error', topic, message.toString());
      this.platform.log.debug(String((err && (err as Error).message ? (err as Error).message : err)));
    }
  }

  cleanup() {
    this.clearOffTimer();
  }

  private clearOffTimer() {
    if (this.offTimer) {
      clearTimeout(this.offTimer);
      this.offTimer = undefined;
    }
  }

  /**
   * Compare a payload with the configured one whether it's a string, number or boolean ( "true" matches true, "1" matches 1 )
   */

  private matchesPayload(value: unknown, expected: unknown): boolean {
    if (expected === undefined || expected === null) {
      return false;
    }
    return String(value).trim().toLowerCase() === String(expected).trim().toLowerCase();
  }

  private setState(isOn: boolean) {
    let value: CharacteristicValue;
    switch (this.device_class) {
      case 'moisture':
        value = isOn ? this.platform.Characteristic.LeakDetected.LEAK_DETECTED : this.platform.Characteristic.LeakDetected.LEAK_NOT_DETECTED;
        break;
      case 'motion':
        value = isOn;
        break;
      default: // doorbell, door, contact
        value = isOn ? this.platform.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
          : this.platform.Characteristic.ContactSensorState.CONTACT_DETECTED;
    }

    if (this.characteristic?.value !== value) {
      this.platform.log.info('Updating \'%s\' binary sensor to %s', this.service?.displayName, value);
      if (this.device_class === 'doorbell' && isOn) {
        const timesOpened = 1 + Number(this.service?.getCharacteristic(this.platform.CustomCharacteristics.TimesOpened).value);
        this.service?.updateCharacteristic(this.platform.CustomCharacteristics.TimesOpened, timesOpened);
      }
      if (this.platform.config.history) {
        const now = Math.round(new Date().valueOf() / 1000);
        const lastActivation = now - this.accessory.context.fakegatoService.getInitialTime();
        this.service?.updateCharacteristic(this.platform.CustomCharacteristics.LastActivation, lastActivation);
      }
    } else {
      this.platform.log.debug('Updating \'%s\' binary sensor to %s', this.service?.displayName, value);
    }

    this.characteristic?.updateValue(value);

    if (this.platform.config.history && this.fakegato && this.accessory.context.fakegatoService?.addEntry) {
      // fakegato door history uses `status`, the other types use their own name
      const key = this.fakegato === 'door' ? 'status' : this.fakegato;
      const entry = { [key]: (this.characteristic?.value ? 1 : 0) };
      debug('Updating fakegato', this.service?.displayName, entry);
      this.accessory.context.fakegatoService.appendData(entry);
    }
  }
}
