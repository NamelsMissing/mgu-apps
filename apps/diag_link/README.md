# Diag Link

Diag Link connects diagnostic apps to the car over its own Wi-Fi hotspot and
hands the service history of the head unit to MotorScope. Version `1.4.3`
includes the ID7 control app and the Store-managed `mgu-diag-link` service.

It replaces OBD Bridge and keeps all of its functions.

## MotorScope: service history

1. Install Diag Link, restart the head unit once and switch on the car hotspot.
2. Join the hotspot with the phone or laptop and connect MotorScope with
   **Fahrzeug suchen**.
3. MotorScope fetches the service history from the head unit by itself and shows
   when it was read. There is no code to type in.

The app must stay installed and running (it starts with the iDrive); you do not
have to open it. The page line `MotorScope: ...` shows the address, how many
entries were read and when they were last sent. **Read service history** reads
them again.

The interface is read-only, reachable from the car hotspot or an OBD adapter, and
answers only for the VIN of this car. Protection is physical reach: the hotspot
password, or access to the OBD port. Whoever has that and knows the VIN can read
the history. The connection is not encrypted.
The [service documentation](../../native/diag-link/README.md#motorscope-interface-v1)
describes the interface.

**Tested so far:** simulated head unit and automated tests. In a car, 1.4.2 read
the service history of the head unit. Handing it to MotorScope, the OBD reach and
version 1.4.3 have not been tested in a car yet.

## Diagnostic apps

The bridge supports the observed bootmod3 (BM3) diagnostic protocol.
The BimmerLink connection over ENET Wi-Fi is experimental. Discovery, the
HSFZ keepalive, fault reads, and data reads are covered by simulated gateway
tests. BimmerLink on a phone with a real vehicle still needs validation.

> [!WARNING]
> Vehicle diagnostics can wake control units and alter their active diagnostic
> sessions even when persistent writes are blocked. Use Diag Link only while
> the vehicle is stationary, keep a recoverable diagnostic path available, and
> do not treat client discovery as proof that every vehicle or operation is
> supported.

Phones and computers join the car hotspot to connect. Diag Link:

- binds discovery and diagnostic listeners only to the selected hotspot
  interface;
- accepts clients from the hotspot subnet and permits one active client;
- relays a real vehicle gateway when one answers discovery;
- can use ID7's TASU service as a virtual route after reading and validating
  the vehicle VIN. These TASU requests run inside the Diag Link app
  process, the same way the other MGU apps reach TASU, so **the app must keep
  running** while a phone is connected (it starts with the iDrive);
- forwards bounded identification, fault-reading, metadata, session, and
  tester-present operations; and
- refuses coding, clearing, actuator control, security access, ECU reset, and
  programming requests before they reach an ECU.

The UI can enable or disable the service, check the vehicle route, and save a
redacted diagnostic report. Routine status and exports omit VINs, serial
numbers, and raw diagnostic payloads.

## Try BimmerLink over ENET Wi-Fi

1. Install or update Diag Link and its companion service in MGU Store.
   Park the vehicle and enable the car hotspot.
2. The **Diag Link** app starts automatically with the iDrive (about
   1-2 minutes after start-up). It must stay running; you do not have to open it. As soon as the
   app and the hotspot are both there, the service reads the VIN once over TASU.
   Wait until the status shows `Vehicle route: tasu vin verified` and
   `app link: yes`. If it does not, press **Check route**.
3. Join the car's Wi-Fi hotspot on the phone. On iOS, grant BimmerLink Local
   Network access.
4. Select an ENET Wi-Fi adapter profile in BimmerLink, such as **MHD ENET Wi-Fi**
   if offered, then connect. The validated identity stays cached while the
   hotspot and the app stay up, so discovery is answered immediately.
5. Check whether BimmerLink identifies the vehicle and can read faults and live
   values. If a step fails, **Save diagnostics** in Diag Link exports the
   discovery counters and redacted diagnostic operation metadata.

Available reads depend on the vehicle, adapter profile, and diagnostic route.
The bridge uses HSFZ over IPv4. It blocks functions such as clearing faults,
battery registration, and actuator control.

## Use MotorScope over the car hotspot

MotorScope (iOS app or Windows on a laptop) connects like an ENET Wi-Fi
adapter: join the car hotspot, open **Fahrzeug suchen**, and MotorScope finds
the bridge at the MGU's hotspot address (for example `172.16.222.97`). Reads
work: identification, fault memory, live values and the ECU list. Coding,
clearing faults and other writes stay blocked by the bridge; MotorScope shows
them as blocked by Diag Link.

### Changes in 1.4.3

- The car is identified as soon as the hotspot is on, not only when a phone
  searches. The VIN read takes about six seconds, too long for the first search,
  so MotorScope reported that no gateway was found.
- Searching again while the VIN is still being read works. The connection given up
  before no longer blocks the new one.

### Changes in 1.4.2

- The car is identified over an OBD adapter as well: after the hotspot was
  switched off, and without a hotspot interface, the VIN could not be read.
- A vehicle interface that cannot open its port is tried again on its own. The
  retry of 1.4.1 also closed the working ones every 15 seconds.
- The log says when a device was refused because it is in a different network.

### Changes in 1.4.1

- A vehicle interface that does not open on the first try is tried again, and
  its firewall rule is restored without a hotspot too. While the service is
  switched off, the interface answers nothing. The status shows the OBD address.

### Changes in 1.4.0

- The MotorScope interface is now also offered on the vehicle interfaces, so the
  service history can be fetched over an OBD adapter, not only the hotspot. It
  stays read-only and VIN-bound. Whether the car passes the connection through
  to the head unit still needs a test in the car.

### Changes in 1.3.0

- New name for app and service (before: OBD Bridge).
- New interface for MotorScope with the service history of the head unit.
- The page shows the interface address, the last reading and the last transfer,
  and has a **Read service history** button.

### Changes before the new name

The following versions were released as OBD Bridge.

### Changes in 1.2.4 (service 1.2.3)

- MotorScope opens a fresh diagnostic channel after every unanswered request.
  The service closed the shared TASU session on each disconnect and refused a
  reconnect that arrived before the old channel was cleaned up. A reconnect
  from the same device now takes over the stale channel (`tcpReplaced`), and
  the TASU session stays up between clients; leftover replies are discarded
  so they cannot reach the next client.
- An ECU that does not answer within 6 s (10 s after `NRC 78`) no longer ends
  the whole TASU session with `ecu_timeout`. Like a real ENET gateway, only
  that request goes unanswered. The private VIN route check still fails on it.
- Another device in the hotspot still cannot take over an active client.

### Changes in 1.2.3

- The app declares `mguAppStartType: autostart`, so MainApp starts it after
  boot and the TASU app relay is available without opening the app. On the
  G21 the other autostart apps start 80-100 s after boot.
- The outdated-service warning compares against the required service
  version, so an app-only update no longer warns. The service stays `1.2.2`.

### Changes in 1.2.2

- G21 test: all BimmerLink functions worked, but a connection error appeared
  right after connecting. One request was rejected by TASU's transport
  (`transport_rejected`), which ended the whole session. Like a real ENET
  gateway, the bridge now acknowledges such a request and lets only that
  request time out; the session continues. The VIN route check still treats
  it as a failure. Status counts these as `transportRejected`.
- Fixed the app relay key: it reused `sid`, which helper traces use for the
  UDS service ID, so request traces were dropped (status showed
  `TASU calls: 0`).
- Clearing the fault memory (`0x14`) stays blocked.

### Changes in 1.2.1

- First vehicle test (G21): BimmerLink connected over the app relay and read
  vehicle information. Live data and DPF failed because BimmerLink builds
  volatile dynamic DIDs (`0x2C 03/01 F3xx`), which were blocked. Clearing one
  F3xx DID and defining it from ordinary source DIDs is now allowed on any
  ECU. Define-by-memory-address stays limited to the observed BM3 forms.
- The app warns when the running service version differs from the app.

### Changes in 1.2.0

- TASU requests now run in the app process. The `1.1.x` standalone helper
  received TASU verdicts on the G21 but never a response event. The helper
  remains only as a fallback while the app is closed.
- A validated TASU identity stays cached for the hotspot session instead of
  30 seconds. Phone discovery no longer needs a route check right before
  connecting.
- Discovery keeps reading datagrams during a route check and answers the
  client once the identity is known. Padded identification requests are
  accepted.
- HSFZ vehicle identification over TCP is answered by the virtual gateway
  and forwarded to a real gateway.

## Build and test

Node.js 22 and Go 1.24.7 (another Go release produces a different binary hash).
From the repository root:

```sh
node tests/diag_link.test.js
node tests/diag_link_relay.test.js
node tests/diag_link_tasu_session.test.js
go -C native/diag-link test ./...
node tools/build_diag_link.js          # after changing the service
node tools/build_diag_link.js --check  # committed binary belongs to the source
```

`native/diag-link/tasu-worker.js` and `tasu-lock.js` are identical copies of the
files in this folder; the tests compare them.

See the [service documentation](../../native/diag-link/README.md) for the
network boundary and permitted diagnostic operations.

## License

Developed from OBD Bridge by Noahbg (MIT). See [LICENSE](LICENSE).
