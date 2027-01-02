import createDebug from 'debug';
import fakegato from 'fakegato-history';
import {
  API,
  Characteristic,
  CharacteristicSetCallback,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  Service,
} from 'homebridge';
import { EveHomeKitTypes } from 'homebridge-lib/EveHomeKitTypes';

// Local methods

import { Mqtt } from './lib/Mqtt.js';
import { TasmotaDiscoveryMessage } from './lib/TasmotaTypes.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { tasmotaBinarySensorService } from './tasmotaBinarySensorService.js';
import { tasmotaClimateService } from './tasmotaClimateService.js';
import { tasmotaFanService } from './tasmotaFanService.js';
import { tasmotaGarageService } from './tasmotaGarageService.js';
import { tasmotaLightService } from './tasmotaLightService.js';
import { tasmotaSensorService } from './tasmotaSensorService.js';
import { tasmotaSwitchService } from './tasmotaSwitchService.js';
import { findVal, isOmgSystemEntity, normalizeMessage, omgAccessoryInfo } from './utils.js';
const debug = createDebug('Tasmota:platform');

// The broker may be away this long, such as for a restart, before the accessories show "No Response"
const BROKER_GRACE_MS = 2 * 60 * 1000;

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */

interface DiscoveryTopicMap {
  topic: string
  type: string
  uniq_id: string
  uuid: string
}

type TasmotaService =
  tasmotaGarageService |
  tasmotaSwitchService |
  tasmotaLightService |
  tasmotaSensorService |
  tasmotaBinarySensorService |
  tasmotaFanService |
  tasmotaClimateService;




/**
 * TasmotaPlatform
 */

export class tasmotaPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly CustomServices: any;

  public readonly CustomCharacteristics: any;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];
  private readonly defunctAccessories: PlatformAccessory[] = [];
  public readonly services: Record<string, TasmotaService> = {};

  private discoveryTopicMap: DiscoveryTopicMap[] = [];

  // Debounced discovery buffering: collect all messages for a device before processing
  private pendingDiscovery: Map<string, Array<{ topic: string; config: TasmotaDiscoveryMessage }>> = new Map();
  private pendingTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  public discoveryDebounce: number;

  // Track devices for which the teleperiod command has already been sent (once per device)
  private teleperiodSent: Set<string> = new Set();

  public mqttHost: Mqtt;
  // Auto removal of non responding devices

  private cleanup: number;
  private timeouts: Record<number, NodeJS.Timeout> = {};
  private timeoutCounter: number = 1;
  private brokerTimer?: ReturnType<typeof setTimeout>;
  private brokerIsLost = false;
  private readonly waitingForDiscovery = new Set<PlatformAccessory>();

  private debug: any;

  public FakeGatoHistoryService: any;
  public teleperiod = 300;

  constructor(
    public readonly log: Logger,

    public readonly config: any,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.CustomServices = new EveHomeKitTypes(this.api).Services;
    this.CustomCharacteristics = new EveHomeKitTypes(this.api).Characteristics;

    this.log.debug('Finished initializing platform:', this.config.name);
    this.cleanup = (this.config.cleanup !== undefined ? this.config.cleanup : 0); // #46
    this.debug = this.config.debug || false;
    this.teleperiod = this.config.teleperiod || 300;
    this.discoveryDebounce = this.config.discoveryDebounce ?? 250;

    if (this.debug) {
      let namespaces = createDebug.disable();

      // this.log("DEBUG-1", namespaces);
      if (namespaces) {
        namespaces = `${namespaces},Tasmota*`;
      } else {
        namespaces = 'Tasmota*';
      }
      // this.log("DEBUG-2", namespaces);
      createDebug.enable(namespaces);
    }

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      // log.debug('this.accessories as loaded', this.accessories[0]?.services)
      // run the method to discover / register your devices as accessories
      debug('%d accessories for cleanup', this.defunctAccessories.length);
      if (this.defunctAccessories.length > 0) {
        this.cleanupDefunctAccessories();
      }
      this.discoverDevices();

      if (this.config.history) {
        this.FakeGatoHistoryService = fakegato(this.api);

        // Only addEntries that match the expected profile of the function.

        this.FakeGatoHistoryService.prototype.appendData = function (entry: any) {
          entry.time = Math.round(new Date().valueOf() / 1000);
          switch (this.accessoryType) {
            default:
              // debug('unhandled this.accessoryType', this.accessoryType);
              this.addEntry(entry);
          }
        };
      }
    });

    this.mqttHost = new Mqtt(this.config);
    this.mqttHost.on('Disconnected', () => this.brokerDisconnected());
    this.mqttHost.on('Connected', () => this.brokerConnected());
  }

  private brokerDisconnected() {
    clearTimeout(this.brokerTimer);
    this.brokerTimer = setTimeout(() => {
      this.log.warn('No connection to the MQTT broker, accessories show No Response until it is back');
      this.brokerIsLost = true;
      Object.values(this.services).forEach(service => service.brokerLost());
    }, BROKER_GRACE_MS);
  }

  private brokerConnected() {
    clearTimeout(this.brokerTimer);
    if (this.brokerIsLost) {
      this.brokerIsLost = false;
      this.log.info('Connected to the MQTT broker again');
      Object.values(this.services).forEach(service => service.brokerBack());
    }
  }

  private writableCharacteristics(accessory: PlatformAccessory) {
    return accessory.services.filter(x => x.UUID !== this.Service.AccessoryInformation.UUID)
      .flatMap(service => service.characteristics)
      .filter(x => x.props.perms.includes(this.api.hap.Perms.PAIRED_WRITE) && x.UUID !== this.Characteristic.ConfiguredName.UUID);
  }

  /**
   * Nothing can be sent to a restored accessory until its discovery message arrives, such as when the broker is
   * down at startup. HomeKit would show those commands as done.
   */
  private refuseCommands(accessory: PlatformAccessory) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    this.writableCharacteristics(accessory).forEach(x => x.onSet(() => {
      this.log.error('Command for \'%s\' failed: the device was not discovered yet', accessory.displayName);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }));
    this.waitingForDiscovery.add(accessory);
  }

  private acceptCommands(accessory: PlatformAccessory) {
    if (this.waitingForDiscovery.delete(accessory)) {
      this.writableCharacteristics(accessory).forEach(x => x.removeOnSet());
    }
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);

    debug('Load: "%s" %d services', accessory.displayName, accessory.services.length);

    if (accessory.services.length > 1) {
      // debug('context', accessory.context);
      if (this.cleanup > 0) {
        accessory.context.timeout = this.autoCleanup(accessory);
      }

      // add the restored accessory to the accessories cache so we can track if it has already been registered
      this.accessories.push(accessory);
      this.refuseCommands(accessory);
    } else {
      this.log.warn('Warning: Removing incomplete accessory definition from cache:', accessory.displayName);
      this.defunctAccessories.push(accessory);
    }
  }

  /* Check the topic against the configuration's filterList.
   */
  isTopicAllowed(topic: string, filter: string, filterAllow: Array<string>, filterDeny: Array<string>): boolean {
    // debug('isTopicFiltered', topic)
    let defaultAllow = true;
    let allowThis = false;

    if (filter) {
      defaultAllow = false;

      if (topic.match(filter)) {
        debug('isTopicFiltered matched filter', filter);
        allowThis = true;
      }
    }

    if (filterAllow) {
      defaultAllow = false;

      for (const filter of filterAllow) {
        if (topic.match(filter)) {
          debug('isTopicFiltered matched filterAllow entry', filter);
          allowThis = true;
        }
      }
    }

    if (filterDeny) {
      for (const filter of filterDeny) {
        if (topic.match(filter)) {
          debug('isTopicFiltered matched filterDeny entry', filter);
          return false;
        }
      }
    }

    return allowThis || defaultAllow;
  }

  /**
   * This is an example method showing how to register discovered accessories.
   * Accessories must only be registered once, previously created accessories
   * must not be registered again to prevent "duplicate UUID" errors.
   */
  discoverDevices() {
    debug('discoverDevices');
    // EXAMPLE ONLY
    // A real plugin you would discover accessories from the local network, cloud services
    // or a user-defined array in the platform config.



    // debug('MqttHost', mqttHost);

    this.mqttHost.on('Remove', (topic) => {
      // debug('remove-0', topic);
      if (this.discoveryTopicMap[topic]) {
        const existingAccessory = this.accessories.find(accessory => accessory.UUID === this.discoveryTopicMap[topic].uuid);
        if (existingAccessory) {
          // debug('MQTT Remove', this.discoveryTopicMap[topic]);
          switch (this.discoveryTopicMap[topic].type) {
            case 'Service':
              this.serviceCleanup(this.discoveryTopicMap[topic].uniq_id, existingAccessory);
              break;
            case 'Accessory':
              this.accessoryCleanup(existingAccessory);
              break;
          }
          delete this.discoveryTopicMap[topic];
        } else {
          debug('missing accessory', topic, this.discoveryTopicMap[topic]);
        }
      } else {
        // debug('Remove failed', topic);
      }
    });

    this.mqttHost.on('Discovered', (topic, config) => {
      if (this.isTopicAllowed(topic, this.config.filter, this.config.filterAllow, this.config.filterDeny)) {
        // Quick pre-check: only buffer if the message has a device identifier
        const rawMessage = normalizeMessage(config);
        const identifier = rawMessage.dev?.ids?.[0];
        if (!identifier) {
          this.log.warn('Warning: Malformed HASS Discovery message', topic, config.name);
          return;
        }

        // Buffer message for this device
        if (!this.pendingDiscovery.has(identifier)) {
          this.pendingDiscovery.set(identifier, []);
        }
        this.pendingDiscovery.get(identifier)!.push({ topic, config });
        debug('Buffering discovery for %s (%d messages pending)', identifier, this.pendingDiscovery.get(identifier)!.length);

        // Reset the debounce timer for this device
        const existing = this.pendingTimers.get(identifier);
        if (existing) {
          clearTimeout(existing);
        }
        this.pendingTimers.set(
          identifier,
          setTimeout(() => this.flushPendingDiscovery(identifier), this.discoveryDebounce),
        );
      } else {
        debug('filtered', topic);
      }
    });
  }

  /**
   * Called when the debounce timer fires for a device. Sorts all buffered
   * discovery messages for that device by topic and processes them in order.
   */
  private flushPendingDiscovery(identifier: string): void {
    const pending = this.pendingDiscovery.get(identifier);
    if (!pending) {
      return;
    }

    this.pendingTimers.delete(identifier);
    this.pendingDiscovery.delete(identifier);

    // Sort by topic for deterministic, reproducible processing order:
    // 1. Primary service types first (switch, light, garageDoor, fan, binary_sensor)
    // 2. General sensors (non-status) next  — homeassistant/sensor/<id>/config
    // 3. Status sensors last               — homeassistant/sensor/<id>_status/config
    // The type is taken from the second segment of the topic path:
    //   homeassistant/<type>/<uniq_id>/config
    const topicPriority = (entry: { topic: string; config: TasmotaDiscoveryMessage }): number => {
      const topicType = entry.topic.split('/')[1];
      if (topicType !== 'sensor') {
        return 0;
      } // switch, light, fan, binary_sensor, garageDoor
      if ((entry.config.uniq_id ?? '').endsWith('_status')) {
        return 2;
      } // sensor/_status — always last
      return 1; // all other sensors
    };
    pending.sort((a, b) => {
      const diff = topicPriority(a) - topicPriority(b);
      return diff !== 0 ? diff : a.topic.localeCompare(b.topic);
    });
    debug('flushPendingDiscovery: %s — processing %d messages', identifier, pending.length);

    for (const { topic, config } of pending) {
      // This runs from a timer, where an error that nobody catches stops Homebridge
      try {
        this.processDiscoveredMessage(topic, config);
      } catch (err: unknown) {
        this.log.error('Could not process the discovery message on %s: %s', topic, err instanceof Error ? err.message : String(err));
      }
    }
  }

  /**
   * Processes a single normalised discovery message. Called for each message
   * in topic-sorted order after the per-device debounce window closes.
   */
  private processDiscoveredMessage(topic: string, config: TasmotaDiscoveryMessage): void {
    let message = normalizeMessage(config);
    // debug('normalizeMessage ->', message);
    if (message.dev?.ids?.[0]) {
      const identifier = message.dev.ids[0]; // Unique per accessory
      const uniq_id: string = message.uniq_id as string; // Unique per service
      if (!uniq_id) {
        this.log.warn('Warning: HASS Discovery message without a unique_id, skipping', topic, config.name);
        return;
      }

      message = this.discoveryOveride(uniq_id, message);
      debug('Discovered ->', topic, config.name, message);
      const uuid = this.api.hap.uuid.generate(identifier);

      // OMG climate configs carry only dev.ids, and the rssi sensor that used to set the
      // accessory information may be hidden, so take it from any OMG message that has it
      const omgInfo = omgAccessoryInfo(message);
      const infoAccessory = omgInfo && this.accessories.find(accessory => accessory.UUID === uuid);
      if (omgInfo && infoAccessory) {
        infoAccessory.getService(this.Service.AccessoryInformation)!
          .setCharacteristic(this.Characteristic.Manufacturer, omgInfo.manufacturer)
          .setCharacteristic(this.Characteristic.Model, omgInfo.model)
          .setCharacteristic(this.Characteristic.FirmwareRevision, omgInfo.firmware)
          .setCharacteristic(this.Characteristic.SerialNumber, identifier);
      }

      if ((this.config.hideOmgSystem ?? true) && isOmgSystemEntity(message, uniq_id)) {
        debug('Skipping OpenMQTTGateway system entity', topic, uniq_id);
        // remove any service previously created or restored from cache for this entity
        const cachedAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
        if (cachedAccessory) {
          if (this.services[uniq_id]) {
            this.serviceCleanup(uniq_id, cachedAccessory);
          } else {
            const serviceUuid = this.api.hap.uuid.generate(uniq_id);
            const cachedService = cachedAccessory.services.find(service => service.UUID === serviceUuid || service.subtype === serviceUuid);
            if (cachedService) {
              cachedAccessory.removeService(cachedService);
              this.api.updatePlatformAccessories([cachedAccessory]);
            }
          }
        }
        return;
      }

      // see if an accessory with the same uuid has already been registered and restored from
      // the cached devices we stored in the `configureAccessory` method above
      const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

      if (existingAccessory) {
        // the accessory already exists

        this.log.info('Found existing accessory: %s - %s', message.name, uniq_id);

        existingAccessory.context.device[uniq_id] = message;
        existingAccessory.context.identifier = identifier;

        this.discoveryTopicMap[topic] = { topic, type: 'Service', uniq_id, uuid };

        if (this.services[uniq_id]) {
          this.log.warn('Restoring existing service from cache:', message.name);
          this.services[uniq_id].refresh();
          const topicType = message.tasmotaType === 'sensor' && !message.dev_cla ? 'Accessory' : 'Service';
          this.discoveryTopicMap[topic] = { topic, type: topicType, uniq_id, uuid };
        } else if (message.name) {
          this.log.info('Creating service:', message.name, message.tasmotaType);
          this.acceptCommands(existingAccessory);
          const service = this.createService(message.tasmotaType, existingAccessory, uniq_id);
          if (service) {
            this.services[uniq_id] = service;
            const topicType = message.tasmotaType === 'sensor' && !message.dev_cla ? 'Accessory' : 'Service';
            this.discoveryTopicMap[topic] = { topic, type: topicType, uniq_id, uuid };
          }
        } else {
          this.log.warn('Warning: missing friendly name for topic ', topic);
        }

        debug('discoveryDevices - this.api.updatePlatformAccessories - %d', existingAccessory.services.length);
        this.api.updatePlatformAccessories([existingAccessory]);
      } else if (message.name) {
        // the accessory does not yet exist, so we need to create it
        this.log.info('Adding new accessory:', message.name);

        // create a new accessory
        const accessory = new this.api.platformAccessory(message.name, uuid);

        // store a copy of the device object in the `accessory.context`
        accessory.context.device = {};
        accessory.context.device[uniq_id] = message;
        accessory.context.identifier = identifier;

        const service = this.createService(message.tasmotaType, accessory, uniq_id);
        if (service) {
          this.services[uniq_id] = service;
          const topicType = message.tasmotaType === 'sensor' && !message.dev_cla ? 'Accessory' : 'Service';
          this.discoveryTopicMap[topic] = { topic, type: topicType, uniq_id, uuid };
        }

        debug('discovery devices - this.api.registerPlatformAccessories - %d', accessory.services.length);
        if (service && accessory.services.length > 1) {
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          this.accessories.push(accessory);
        } else if (service) {
          this.log.warn('Warning: incomplete HASS Discovery message and device definition', topic, config.name);
        }
      } else {
        this.log.warn('Warning: Missing accessory friendly name', topic, config.name);
      }

      if (this.services[uniq_id] && this.services[uniq_id].service &&
        this.services[uniq_id].service.getCharacteristic(this.Characteristic.ConfiguredName).listenerCount('set') < 1) {
        (this.services[uniq_id].service.getCharacteristic(this.Characteristic.ConfiguredName)
          || this.services[uniq_id].service.addCharacteristic(this.Characteristic.ConfiguredName))
          .on('set', setConfiguredName.bind(this.services[uniq_id]));
      }

      // Send teleperiod once per physical device, after the _status message (which is always
      // processed last). Derive the cmnd topic from the stat_t in the status message.
      if (uniq_id.endsWith('_status') && !this.teleperiodSent.has(identifier)) {
        const statTopic: string | undefined = message.stat_t;
        if (statTopic && !statTopic.match(/[+#]/)) {
          const teleperiodTopic = `${statTopic.substring(0, statTopic.lastIndexOf('/') + 1).replace('tele', 'cmnd')}teleperiod`;
          debug('Sending teleperiod for %s → %s = %d', identifier, teleperiodTopic, this.teleperiod);
          this.mqttHost.sendMessage(teleperiodTopic, this.teleperiod.toString());
          this.teleperiodSent.add(identifier);
        }
      }
    } else {
      this.log.warn('Warning: Malformed HASS Discovery message', topic, config.name);
    }
  }

  private createService(tasmotaType: string | undefined, accessory: PlatformAccessory, uniq_id: string): TasmotaService | undefined {
    switch (tasmotaType) {
      case 'switch':
        return new tasmotaSwitchService(this, accessory, uniq_id);
      case 'garageDoor':
        if (!accessory.context.device[uniq_id].stat_t) {
          this.log.warn('Warning: Garage door without a state topic, skipping', accessory.context.device[uniq_id].name);
          return undefined;
        }
        return new tasmotaGarageService(this, accessory, uniq_id);
      case 'light':
        return new tasmotaLightService(this, accessory, uniq_id);
      case 'fan':
      case 'fanFixed':
        return new tasmotaFanService(this, accessory, uniq_id);
      case 'sensor':
        return new tasmotaSensorService(this, accessory, uniq_id);
      case 'climate':
        return new tasmotaClimateService(this, accessory, uniq_id);
      case 'binary_sensor':
        return new tasmotaBinarySensorService(this, accessory, uniq_id);
      default:
        this.log.warn('Warning: Unhandled Tasmota device type', tasmotaType);
        return undefined;
    }
  }


  discoveryOveride(uniq_id: string, message: any) {
    if (this.config.override) { // pre version 0.1.0 override configuration
      const overrides: Record<string, any> = {};
      for (const [key, value] of Object.entries(this.config.override)) {
        overrides[key] = value;
      }
      if (overrides[uniq_id]) {
        const merged = { ...message, ...this.config.override[uniq_id] };
        return normalizeMessage(merged);
      }
    } else if (this.config.injections) {

      this.config.injections.forEach((overide: any) => {
        if (overide.topic === uniq_id) {

          overide.injection.forEach((inject: any) => {
            message[inject.key] = inject.value;
          });
        }
      });
    }
    return normalizeMessage(message);
  }

  serviceCleanup(uniq_id: string, existingAccessory: PlatformAccessory) {
    // debug('service array', this.services);
    debug('serviceCleanup', uniq_id);
    if (this.services[uniq_id]) {
      if (this.services[uniq_id].service) {
        this.log.info('Removing Service', this.services[uniq_id].service?.displayName);

        this.services[uniq_id].cleanup();

        // Remove only this service's listeners, other services may share the topic
        for (const subscription of [this.services[uniq_id].statusSubscribe, this.services[uniq_id].availabilitySubscribe]) {
          if (!subscription?.event) {
            continue;
          }
          if (this.mqttHost.listeners(subscription.event).includes(subscription.callback)) {
            this.mqttHost.removeListener(subscription.event, subscription.callback);
          } else if (this.mqttHost.listenerCount(subscription.event) === 1) {
            // Service that registered a different function than it stored, and nobody else listens
            this.mqttHost.removeAllListeners(subscription.event);
          } else {
            debug('serviceCleanup - listener not found for shared topic', subscription.event);
          }
        }
        // This error message is stupid......
        existingAccessory.removeService(this.services[uniq_id].service);
        delete this.services[uniq_id];
        debug('serviceCleanup - this.api.updatePlatformAccessories', uniq_id);
        this.api.updatePlatformAccessories([existingAccessory]);
      } else {
        debug('serviceCleanup - object');
        delete this.services[uniq_id];
      }
    } else {
      debug('No service', uniq_id);
    }
  }

  autoCleanup(accessory: PlatformAccessory, delay = this.cleanup * 60 * 60 * 1000): number | null {
    let timeoutID: number;
    // debug('autoCleanup', this.cleanup, accessory.displayName, accessory.context);
    // Check if 'stat_t' is available in the accessory context
    if (this.cleanup) {
      if (findVal(accessory.context.device, 'stat_t')) {
        if (accessory.context.timeout) {
          // Clear existing timeout if present
          timeoutID = accessory.context.timeout;
          clearTimeout(this.timeouts[timeoutID]);
          delete this.timeouts[timeoutID];
        }

        // Create a new timeout ID and store it
        timeoutID = this.timeoutCounter++;
        this.timeouts[timeoutID] = setTimeout(
          () => this.cleanupSilentAccessory(accessory),
          delay,
        );

        // Save the new timeout ID in the accessory context for future clearing
        accessory.context.timeout = timeoutID;

        return timeoutID;
      } else {
        // Return null if 'stat_t' is unavailable
        return null;
      }
    } else {
      return null;
    }
  }

  /**
   * The accessory sent nothing for the cleanup interval. That only says something about the device when the broker
   * was connected all that time, so otherwise wait for the rest of a full interval.
   */
  private cleanupSilentAccessory(accessory: PlatformAccessory): void {
    const remaining = this.cleanup * 60 * 60 * 1000 - this.mqttHost.connectedFor();
    if (remaining > 0) {
      debug('Not removing %s, the broker was not connected long enough', accessory.displayName);
      this.autoCleanup(accessory, remaining);
      return;
    }
    this.accessoryCleanup(accessory);
  }

  accessoryCleanup(existingAccessory: PlatformAccessory): void {
    this.log.info('Removing Accessory:', existingAccessory.displayName);

    // Find related services for the accessory by UUID
    const accessoryUUID = existingAccessory.UUID;
    const matchingServices = Object.keys(this.services).filter(
      (key) => this.services[key]?.accessory?.UUID === accessoryUUID,
    );

    // Cleanup each matching service
    matchingServices.forEach((serviceKey) => {
      this.serviceCleanup(serviceKey, existingAccessory);
    });

    // Remove the accessory from the internal accessory list
    const accessoryIndex = this.accessories.findIndex(
      (accessory) => accessory.UUID === accessoryUUID,
    );
    if (accessoryIndex !== -1) {
      this.accessories.splice(accessoryIndex, 1);
    }

    // Clear and remove associated timeout, if any
    const timeoutID = existingAccessory.context.timeout;
    if (this.timeouts[timeoutID]) {
      clearTimeout(this.timeouts[timeoutID]);
      delete this.timeouts[timeoutID];
    }

    // Unregister the accessory from the platform
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory]);
    debug('Accessory unregistered:', existingAccessory.displayName);
  }


  // Remove defunct accessories discovered during startup

  cleanupDefunctAccessories() {
    this.defunctAccessories.forEach((accessory) => {
      debug('Removing', accessory.displayName);
      this.accessoryCleanup(accessory);
    });
  }
}


function setConfiguredName(this: tasmotaSwitchService | tasmotaGarageService | tasmotaLightService | tasmotaFanService | tasmotaSensorService | tasmotaBinarySensorService, value: any, callback: CharacteristicSetCallback) {
  this.platform.log.debug('setConfiguredName for Service %sto %s', this.service?.displayName, value);
  if (this.service) {
    this.service.displayName = value;
    this.service.setCharacteristic(this.platform.Characteristic.Name, this.service.displayName);
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }
  callback();
}