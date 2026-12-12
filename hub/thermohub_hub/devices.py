# Thermostat access. HomeKitDevices talks to real ecobees on the local network (HomeKit over IP);
# SimDevices fakes thermostats for testing without hardware.
import asyncio
import logging
import random
import re

log = logging.getLogger('thermohub')

MODES = ['off', 'heat', 'cool', 'auto']  # HomeKit TargetHeatingCoolingState 0..3
EQUIPMENT = {0: 'idle', 1: 'heating', 2: 'cooling'}  # CurrentHeatingCoolingState


def c_to_f(c):
    return None if c is None else round(c * 9 / 5 + 32, 1)


def f_to_c(f):
    return round((f - 32) * 5 / 9, 1)


def clean_alert(text):
    """Alert text as read from the ecobee, or None when there is no alert. With nothing pending the ecobee
    still reports a message ('The Hive is humming along. You have no pending alerts or reminders.')."""
    if not isinstance(text, str) or not text.strip():
        return None
    text = ' '.join(text.split())
    if re.search(r'no pending alerts', text, re.I):
        return None
    return text if text[-1] in '.!?…' else text + '…'  # ecobee cuts the text off at about 100 characters


def entity_for(name, taken):
    """Dashboard entity id (climate.<slug>), unique on this hub."""
    base = 'climate.' + (re.sub(r'[^a-z0-9]+', '_', name.lower()).strip('_') or 'thermostat')
    entity, n = base, 2
    while entity in taken:
        entity, n = f'{base}_{n}', n + 1
    return entity


# ---------------------------------------------------------------- HomeKit
class HomeKitThermostat:
    def __init__(self, alias, entity, name, pairing):
        self.alias, self.entity, self.name, self.model = alias, entity, name, 'ecobee'
        self.pairing = pairing
        self.chars = None  # {key: (aid, iid, min, max)}

    async def _map(self):
        from aiohomekit.model import Accessories
        from aiohomekit.model.characteristics import CharacteristicsTypes as C
        from aiohomekit.model.services import ServicesTypes as S

        accs = Accessories.from_list(await self.pairing.list_accessories_and_characteristics())
        acc = next((a for a in accs if a.services.first(service_type=S.THERMOSTAT)), None)
        if not acc:
            raise RuntimeError(f'{self.name} has no thermostat service')
        info = acc.services.first(service_type=S.ACCESSORY_INFORMATION)
        if info:
            self.model = ' '.join(filter(None, [info.value(C.MANUFACTURER), info.value(C.MODEL)]))[:100] or 'ecobee'
        thermo = acc.services.first(service_type=S.THERMOSTAT)
        wanted = {
            'temp': C.TEMPERATURE_CURRENT, 'target': C.TEMPERATURE_TARGET,
            'heat': C.TEMPERATURE_HEATING_THRESHOLD, 'cool': C.TEMPERATURE_COOLING_THRESHOLD,
            'mode': C.HEATING_COOLING_TARGET, 'state': C.HEATING_COOLING_CURRENT,
            'humidity': C.RELATIVE_HUMIDITY_CURRENT,
        }
        chars = {k: thermo[t] for k, t in wanted.items() if thermo.has(t)}
        # ecobee's own alert ("There may be a problem with the Cooling system..."), read separately and less often
        if thermo.has(C.VENDOR_ECOBEE_ALERT_TEXT):
            chars['alert'] = thermo[C.VENDOR_ECOBEE_ALERT_TEXT]
        # ecobee reports its built-in motion sensor as an occupancy sensor on the same accessory
        occ = acc.services.first(service_type=S.OCCUPANCY_SENSOR)
        if occ and occ.has(C.OCCUPANCY_DETECTED):
            chars['occupied'] = occ[C.OCCUPANCY_DETECTED]
        self.chars = {k: (acc.aid, c.iid, c.minValue, c.maxValue) for k, c in chars.items()}

    async def read(self):
        if self.chars is None:
            await self._map()
        chars = {k: c for k, c in self.chars.items() if k != 'alert'}
        res = await self.pairing.get_characteristics([(a, i) for a, i, *_ in chars.values()])
        v = {k: res.get((a, i), {}).get('value') for k, (a, i, *_) in chars.items()}
        mode = MODES[v['mode']] if isinstance(v.get('mode'), int) and 0 <= v['mode'] < 4 else 'auto'
        heat, cool = c_to_f(v.get('heat')), c_to_f(v.get('cool'))
        if mode in ('heat', 'cool') and v.get('target') is not None:  # single setpoint modes use TargetTemperature
            heat, cool = (c_to_f(v['target']), cool) if mode == 'heat' else (heat, c_to_f(v['target']))
        return {'temp': c_to_f(v.get('temp')), 'humidity': v.get('humidity'), 'occupied': bool(v.get('occupied')),
                'equipment': EQUIPMENT.get(v.get('state'), 'idle'), 'mode': mode, 'heat': heat, 'cool': cool}

    async def read_alert(self):
        """The thermostat's current alert text, or None."""
        if self.chars is None:
            await self._map()
        if 'alert' not in self.chars:
            return None
        aid, iid, *_ = self.chars['alert']
        res = await self.pairing.get_characteristics([(aid, iid)])
        return clean_alert(res.get((aid, iid), {}).get('value'))

    def _put(self, out, key, f):
        if key not in self.chars or f is None:
            return
        aid, iid, lo, hi = self.chars[key]
        c = f_to_c(f)
        c = max(lo, c) if lo is not None else c
        c = min(hi, c) if hi is not None else c
        out.append((aid, iid, c))

    async def write(self, mode, heat, cool):
        if self.chars is None:
            await self._map()
        out = [(*self.chars['mode'][:2], MODES.index(mode))]
        if mode == 'heat':
            self._put(out, 'target', heat)
        elif mode == 'cool':
            self._put(out, 'target', cool)
        elif mode == 'auto':
            self._put(out, 'heat', heat)
            self._put(out, 'cool', cool)
        await self.pairing.put_characteristics(out)


class HomeKitDevices:
    """Pairs and controls ecobees over HomeKit. Pairings are stored in settings.json."""

    def __init__(self, settings):
        self.settings = settings
        self.controller = self._zc = self._browser = None
        self.thermostats = {}

    async def start(self):
        from aiohomekit import Controller
        from aiohomekit.zeroconf import HAP_TYPE_TCP, HAP_TYPE_UDP
        from zeroconf.asyncio import AsyncServiceBrowser, AsyncZeroconf

        self._zc = AsyncZeroconf()
        # aiohomekit looks for an existing browser of HomeKit services on the zeroconf instance
        self._browser = AsyncServiceBrowser(self._zc.zeroconf, [HAP_TYPE_TCP, HAP_TYPE_UDP], handlers=[lambda **_: None])
        self.controller = Controller(async_zeroconf_instance=self._zc)
        await self.controller.async_start()
        for alias, p in self.settings.data['pairings'].items():
            self._load(alias, p)

    def _load(self, alias, p):
        pairing = self.controller.load_pairing(alias, dict(p['data']))
        self.thermostats[alias] = HomeKitThermostat(alias, p['entity'], p['name'], pairing)

    async def stop(self):
        if self.controller:
            await self.controller.async_stop()
        if self._browser:
            await self._browser.async_cancel()
        if self._zc:
            await self._zc.async_close()

    def list(self):
        return list(self.thermostats.values())

    def _query_network(self):
        """Ask the network again for HomeKit devices and their current status (paired or not).

        aiohomekit lists only what it has already heard, and the background browser re-asks rarely once it has
        been running a while. A thermostat put into pairing mode announces its new status once; if that
        multicast is missed (common on Wi-Fi), it stayed listed as paired until announced again.
        """
        from aiohomekit.zeroconf import HAP_TYPE_TCP, HAP_TYPE_UDP
        from zeroconf import DNSOutgoing, DNSQuestion
        from zeroconf.const import _CLASS_IN, _FLAGS_QR_QUERY, _TYPE_PTR, _TYPE_TXT

        zc = self._zc.zeroconf
        out = DNSOutgoing(_FLAGS_QR_QUERY)  # no known answers, so every device answers in full
        for hap_type in (HAP_TYPE_TCP, HAP_TYPE_UDP):
            out.add_question(DNSQuestion(hap_type, _TYPE_PTR, _CLASS_IN))
            for ptr in zc.cache.async_all_by_details(hap_type, _TYPE_PTR, _CLASS_IN):
                out.add_question(DNSQuestion(ptr.alias, _TYPE_TXT, _CLASS_IN))  # status flag lives in TXT
        zc.async_send(out)

    def _cached_services(self):
        """HomeKit services as the network last described them, read straight from the zeroconf cache.

        aiohomekit's own list only changes when the browser reports an update, which can lag behind the cache;
        the cache always holds the newest TXT record (and so the newest paired/unpaired flag)."""
        from aiohomekit.zeroconf import HAP_TYPE_TCP, HAP_TYPE_UDP, HomeKitService
        from zeroconf.asyncio import AsyncServiceInfo
        from zeroconf.const import _CLASS_IN, _TYPE_PTR

        zc = self._zc.zeroconf
        services = {}
        for hap_type in (HAP_TYPE_TCP, HAP_TYPE_UDP):
            for ptr in zc.cache.async_all_by_details(hap_type, _TYPE_PTR, _CLASS_IN):
                try:
                    info = AsyncServiceInfo(hap_type, ptr.alias)
                    if info.load_from_cache(zc):
                        desc = HomeKitService.from_service_info(info)
                        services[desc.id.lower()] = desc
                except Exception:  # noqa: BLE001 - skip anything that isn't a valid HomeKit record
                    continue
        return services

    async def discover(self, quick=False):
        """HomeKit thermostats on the network that this hub has not paired.

        Each has 'unpaired': False when the thermostat still says it is paired. Its status may simply not have
        reached us yet, so the page still offers to pair it; the thermostat refuses if it really is paired."""
        from aiohomekit.model.categories import Categories
        from aiohomekit.model.status_flags import StatusFlags

        for wait in ((1,) if quick else (1, 1.5, 2.5)):  # repeat in case a query or answer is lost
            self._query_network()
            await asyncio.sleep(wait)
        services = {d.description.id.lower(): d.description async for d in self.controller.async_discover()}
        services.update(self._cached_services())
        found, seen = [], []
        for dev_id, desc in services.items():
            unpaired = bool(desc.status_flags & StatusFlags.UNPAIRED)
            seen.append(f"{desc.name} ({'unpaired' if unpaired else 'paired'}, category {int(desc.category)})")
            if desc.category == Categories.THERMOSTAT and dev_id not in self.thermostats:
                found.append({'id': desc.id, 'name': desc.name, 'unpaired': unpaired})
        if not quick:
            log.info('Find thermostats: HomeKit devices seen: %s', '; '.join(seen) or 'none')
        return sorted(found, key=lambda x: (not x['unpaired'], x['name']))

    async def pair(self, device_id, code, name):
        code = re.sub(r'\D', '', code)
        if len(code) != 8:
            raise ValueError('Enter the 8-digit HomeKit code shown on the thermostat.')
        code = f'{code[:3]}-{code[3:5]}-{code[5:]}'
        name = (name or '').strip() or device_id
        alias = device_id.lower()
        self._query_network()  # refresh its address too, in case it changed
        discovery = await self.controller.async_find(device_id)
        try:
            finish = await discovery.async_start_pairing(alias)
            pairing = await finish(code)
        except Exception as ex:  # noqa: BLE001
            if type(ex).__name__ in ('AlreadyPairedError', 'UnavailableError'):
                raise RuntimeError('The thermostat says it is already paired. On the thermostat open Main Menu → '
                                   'Settings → HomeKit (reset HomeKit if needed) so it shows a code, then try again.') from ex
            if type(ex).__name__ == 'AuthenticationError':
                raise RuntimeError('The thermostat rejected the code. Check the 8-digit HomeKit code it shows now '
                                   '(a reset makes a new code) and try again.') from ex
            if type(ex).__name__ in ('BackoffError', 'MaxTriesError', 'BusyError'):
                raise RuntimeError('The thermostat is refusing pairing attempts for now (too many tries, or busy). '
                                   'Wait a minute, or reset HomeKit on the thermostat, then try again.') from ex
            raise
        entity = entity_for(name, {t.entity for t in self.thermostats.values()})
        self.settings.data['pairings'][alias] = {'entity': entity, 'name': name, 'data': dict(pairing.pairing_data)}
        self.settings.save()
        self.thermostats[alias] = HomeKitThermostat(alias, entity, name, pairing)
        return entity

    async def unpair(self, alias):
        if alias in self.thermostats:
            try:
                await self.controller.remove_pairing(alias)
            except Exception as e:  # noqa: BLE001 - forget it locally even if the thermostat is unreachable
                log.warning('Removing pairing %s on the thermostat failed: %s', alias, e)
            del self.thermostats[alias]
        self.settings.data['pairings'].pop(alias, None)
        self.settings.save()


# ---------------------------------------------------------------- simulation
class SimThermostat:
    def __init__(self, i):
        self.alias = f'sim{i}'
        self.name = f'Sim Thermostat {i}'
        self.entity = f'climate.sim_thermostat_{i}'
        self.model = 'Simulated ecobee'
        self.temp = round(random.uniform(60, 78), 1)
        self.mode, self.heat, self.cool = 'auto', 68.0, 75.0
        self.occupied = False
        self.equipment = 'idle'
        self.alert = None

    async def read_alert(self):
        return self.alert

    async def read(self):
        await asyncio.sleep(0)
        self.occupied = random.random() < 0.15
        heat_on = self.mode in ('heat', 'auto') and self.temp < self.heat - 0.5
        cool_on = self.mode in ('cool', 'auto') and self.temp > self.cool + 0.5
        self.equipment = 'heating' if heat_on else 'cooling' if cool_on else 'idle'
        self.temp = round(self.temp + (0.3 if heat_on else 0) - (0.3 if cool_on else 0) + (55 - self.temp) * 0.003, 1)
        return {'temp': self.temp, 'humidity': 40, 'occupied': self.occupied, 'equipment': self.equipment,
                'mode': self.mode, 'heat': self.heat, 'cool': self.cool}

    async def write(self, mode, heat, cool):
        self.mode = mode
        self.heat = heat if heat is not None else self.heat
        self.cool = cool if cool is not None else self.cool


class SimDevices:
    def __init__(self, count):
        self.thermostats = {t.alias: t for t in (SimThermostat(i + 1) for i in range(count))}

    async def start(self):
        pass

    async def stop(self):
        pass

    def list(self):
        return list(self.thermostats.values())

    async def discover(self, quick=False):
        return [{'id': 'AA:BB:CC:DD:EE:01', 'name': 'ecobee Thermostat (simulated)', 'unpaired': True}]

    async def pair(self, device_id, code, name):
        raise ValueError('Pairing is not available in simulation mode.')

    async def unpair(self, alias):
        self.thermostats.pop(alias, None)
