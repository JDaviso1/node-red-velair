# The Velair Wi-Fi module's local API

What is known about the local HTTP API of UFLEX Velair air conditioners' Wi-Fi module, as used by [`@jdaviso1/node-red-velair`](../README.md). It is undocumented by the manufacturer. Each item says whether it has been confirmed on a real unit.

Tested unit: Velair Compact i16VSD SMART, Generation II, Wi-Fi firmware 20.0.0. Other models and firmware may differ.

> **Unofficial and incomplete.** Use with care: some of the module's endpoints can change the module's network settings or write to the AC's controller (see [endpoints to stay away from](#endpoints-to-stay-away-from)).

## Basics
- Base URL: `http://<IP>/api/v/1/`. Plain HTTP on **port 80**; no other TCP port was found open.
- **No authentication.**
- Replies are JSON. Unknown paths return `404` with a short HTML body, `Not found: /path`.
- The web server is small: send **one request at a time**. Status reads take about 20–50 ms and commands about 20 ms on a local network.
- The Wi-Fi module occasionally restarts on its own (the `uptime` field resets). Requests during a restart time out; retrying a few seconds later works.

### Headers
Send two identity headers with every request:
```
X-UID: <the unit's MAC address, e.g. aa:bb:cc:00:11:22>
X-serial: <the unit's serial number, e.g. INN000000>
```
Status reads work without them. Commands have only been tested **with** them, so send them: read them from a first status reply (`UID` and `setup.serial`).

### Replies
Every reply has `"success": true` or `false`. **For commands, `success: true` only means the command was received, not that it was applied.** A unit in hotel mode, or configured not to heat or cool, answers `success: true` and ignores the command. To be sure, read the status back about 2 seconds later and compare.

A command reply looks like:
```json
{ "success": true, "sw": { "V": "20.0.0" }, "UID": "aa:bb:cc:00:11:22", "setup": { "serial": "INN000000", "name": "Test AC" }, ... }
```

## Endpoints
| Method | Path | Body (form-encoded) | Does | Confirmed on a unit |
|---|---|---|---|---|
| GET | `status` | | full status (below) | yes |
| POST | `power/on`, `power/off` | none | power | yes |
| POST | `set/setpoint` | `p_temp=<whole °C>` | target temperature | yes |
| POST | `set/mode/<mode>` | none | mode: `cooling`, `heating`, `auto`, `fanonly` | yes (the tested unit doesn't keep `fanonly`, see below) |
| POST | `set/fan` | `value=0..3` | fan speed | yes |
| POST | `set/feature/night` | `value=1` or `0` | night mode (and the fan, see below) | yes |

The setpoint range is 16–31 °C (per the manual). In hotel mode it is reported to be 16–24 °C when heating and 22–28 °C when cooling (not yet confirmed).

### Fan values
Tested on the unit, matched with the wall panel's fan keys and the manual. **The status field `fs` doesn't use the same numbers as `set/fan`** (seen on Wi-Fi firmware 20.0.0):

| `set/fan` value | Panel key | `fs` in the status | Manual |
|---|---|---|---|
| 0 | AUTO | 0 | automatic: speed varies with the distance from the setpoint |
| 1 | moon | **2** | minimum speed ("night"); the unit also shifts the setpoint by itself, +1 °C after 1 h and +1 °C after 2 h when cooling (−1 °C when heating); compressor at reduced power |
| 2 | one fan | **1** | medium ("silent") |
| 3 | two fans | 3 | maximum |

**For the first few seconds after `set/fan`, the status just repeats the value written** (so `fs` 1 right after `set/fan` 1). About 3–5 s later it shows the value from the AC's controller (`fs` 2 for the moon). A read-back to check a fan command must wait for that.

`set/feature/night` changes the fan too: night on → moon (`fs` 2), night off → AUTO (`fs` 0), not back to the previous speed. The fan setting is kept when the unit is switched off and on.

### Behavior seen on the tested unit
Each command's effect was watched for up to 60 s after the command:

| Command | Unit on | Unit off |
|---|---|---|
| `set/setpoint` | applied and kept | applied and kept (unit stays off) |
| `set/mode/auto`, `heating`, `cooling` | applied and kept | applied, and **switches the unit on** |
| `set/mode/fanonly` | shown for ~2 s, then **back to the previous mode** | not tried |
| `set/fan` | applied and kept (see the `fs` numbering above) | applied and kept; the panel shows it when the unit is switched on |

Also:
- The wall panel only switches between heating and cooling; it has no auto or fan-only mode (its AUTO key is a fan speed).
- Right after `power/on` or `power/off`, the status briefly shows `wm` = `2`, which isn't a documented mode; a few seconds later it shows the real mode again.
- No field shows whether the compressor or heater is running: with the unit heating (panel sun symbol on, warm air at the vents), `cp`, `ccv`, `cci` and `heatingResistance` stayed 0 and nothing else changed except `cfglwm`, which follows `wm`.
- `fr` was 7 while on and 0 while off.

Example:
```
curl http://<IP>/api/v/1/status
curl -X POST -H "X-UID: <mac>" -H "X-serial: <serial>" -d "p_temp=24" http://<IP>/api/v/1/set/setpoint
```

## Status reply
Top level:

| Field | Meaning |
|---|---|
| `success` | `true` |
| `sw.V` | Wi-Fi module firmware, e.g. `"20.0.0"` |
| `UID` | the module's MAC address, lower case with colons |
| `deviceType` | `"001"` on the tested unit |
| `time` | the unit's clock: `{ d, m, y, h, i }` |
| `net` | `{ ip, sub, gw, dhcp }` |
| `setup` | `{ serial, name }`: the name given in the app |
| `RESULT` | the AC's state, below |

`RESULT`:

| Field | Meaning | Source |
|---|---|---|
| `ps` | power: `1` on, `0` off/standby | confirmed |
| `wm` | working mode: `0` heating, `1` cooling, `3` dehumidification, `4` fan only, `5` auto (`2` seen for a moment after power on/off) | heating, cooling and auto confirmed |
| `sp` | setpoint, whole °C | confirmed |
| `t` | room temperature, **whole °C, rounded** (the wall panel shows tenths; the API doesn't). Measured in the unit, so it can read warm | confirmed |
| `fs` | fan speed: 0 auto, **2 minimum (moon), 1 medium**, 3 maximum; not the `set/fan` numbering (see above) | confirmed |
| `nm` | night mode, `0`/`1` | confirmed |
| `fr` | flap rotation (`7` seen while on, `0` while off) | not yet confirmed |
| `a` | alarms (array; always empty so far, so the format of an entry is unknown). The manual lists the panel's alarm codes: E1 room probe, E2 no communication between panel and main board, E3 seawater probe, E4 condenser probe, F2 low seawater temperature or flow, F3 high pressure, F4 low pressure (refrigerant leak), F5 fan motor, F6 no communication between main board and inverter | manual |
| `heatingDisabled`, `coolingDisabled` | `1` = the unit is configured not to heat / cool, and ignores those commands | not yet confirmed |
| `hotelMode` | `1` = setpoint limited (see above) | not yet confirmed |
| `wifi_signal` | Wi-Fi signal, dBm | confirmed |
| `uptime` | seconds since the Wi-Fi module started | confirmed |
| `cloudConfig`, `cloudStatus`, `connectionStatus` | probably the cloud connection's state; codes unknown | unknown |
| `cp`, `ccv`, `cci` | unknown. **Not** compressor flags: they stayed `0` while the unit was cooling and heating | unknown |
| `hp` | unknown; changes between reads | unknown |
| `cfglwm`, `cm`, `ns`, `timerStatus`, `kl`, `heatingResistance`, `inputFlags`, `ncc`, `pwd`, `daynumber`, `lastkeepAlive`, `uscm`, `x1`–`x3`, `cloudTrace`, `wifi_get_sleep_type`, `lastRefresh` | unknown | |

Values may come as numbers or as numeric strings: compare them as numbers.

## Endpoints to stay away from
These paths also exist. They were deliberately **not** tried:

| Path | Why not |
|---|---|
| `setup`, `network/scan`, `network/set` | change or scan the module's Wi-Fi settings: a mistake could leave the unit unreachable |
| `rs485/read`, `rs485/write` | read and write raw registers on the AC's controller bus |
| `calendar/program`, `set/calendar/on`, `set/calendar/off` | the unit's built-in weekly schedule |
| `set/time` | sets the unit's clock |
| `set/feature/rotation` | flap rotation |

## Remote control
The unit keeps a connection to the manufacturer's cloud, which the Velair app uses to control it away from home. That's outside the scope of this document.
