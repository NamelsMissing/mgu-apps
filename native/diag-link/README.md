# Diag Link service

The `mgu-diag-link` service is the native companion of the Diag Link app. It
provides ENET discovery on UDP 6811, diagnostic transport on TCP 6801 and the
MotorScope interface on TCP 18780. Diagnostics run over the car hotspot; the
MotorScope interface is also offered on the vehicle interfaces, so it works through
an OBD adapter as well. The committed
Linux amd64 binary is built from this directory with the Go standard library.

Version `1.4.3` reads the VIN as soon as both the app and the hotspot are there.
`1.4.0` added the MotorScope interface on the vehicle interfaces (OBD).
`1.3.0` was the service `mgu-obd-adapter` 1.2.3 of OBD Bridge, renamed, with the
MotorScope interface added. Version numbers below 1.3.0 refer to that service.

Version `1.1.3` added support for the observed bootmod3 (BM3) sequence and adds HSFZ
keepalive handling for experimental BimmerLink use in ENET Wi-Fi mode. The
real gateway handles its own keepalives. The virtual TASU gateway acknowledges
addressed keepalive queries locally and consumes keepalive responses without
sending them to the TASU provider.

## MotorScope interface v1

Plain HTTP/1.1 with JSON on the hotspot address and, unless `vehicleLink` is off,
the vehicle-interface addresses too (for OBD); port `linkPort` (default 18780, 0
switches it off). Requests with an `Origin` header are refused, so web pages
cannot use it.

`GET /diaglink/v1/info` tells what answers here. It contains no VIN:

```json
{"service":"diag-link","api":1,"version":"1.4.3","platform":"MGU",
 "features":["diagnostics","service-history"],
 "diagnostics":{"protocol":"HSFZ","port":6801,"discoveryPort":6811,"readOnly":true,"clientConnected":false},
 "vehicleLink":["172.16.74.1:18780"],
 "appConnected":true,"history":{"state":"ok","readAt":"2026-01-02T13:05:00Z","count":12}}
```

`vehicleLink` lists the vehicle-interface addresses the interface also listens on
for OBD; it is empty when that is off or no vehicle interface is up.

`POST /diaglink/v1/service-history` with `Content-Type: application/json` and
`{"vin":"<17 characters>","refresh":true}` starts a new reading. The client then
asks again with `"refresh":false` about once a second until `state` is `ok` or
`error`. The answer to `refresh` always comes from a reading that began after the
request, so it can confirm a change just written. While the answer is
`identifying`, no reading has started yet, so the client repeats `"refresh":true`.

Every answer carries `Content-Length`; chunked transfer is never used.

| `state` | Meaning |
| --- | --- |
| `identifying` | The service is still reading the VIN from the car |
| `reading` | The head unit is being read |
| `ok` | `readAt`, `status` and `sets` are included |
| `error` | `code`: `vehicle_not_identified`, `app_not_running`, `timeout`, `read_failed` |

```json
{"service":"diag-link","api":1,"platform":"MGU","at":"2026-01-02T13:05:03Z","state":"ok",
 "readAt":"2026-01-02T13:05:02Z","status":"E_OK","sets":[
  {"date":"2024-05-02","km":41200,"dealer":"12345","dealerType":1,"status":1,"correction":0,
   "services":[{"code":1,"name":"OELSERVICE","status":1,"remainingKm":30000,"remainingTime":24}]}]}
```

Refused requests answer `{"error":...}`: 400 `request`, 403 `other_vehicle` or
`browser`, 405 `method`, 415 `content_type`.

The VIN assigns the answer to the right car. It is not a secret, because vehicle
identification on UDP 6811 reports it to every device in the hotspot. The hotspot
password is the protection. The transfer is not encrypted.

## Security boundary

- Listeners bind to the selected hotspot interface. Non-bridge wireless
  interfaces must report AP, AP-VLAN, or P2P-GO mode.
- Only same-subnet peers are accepted, and one external client owns the
  diagnostic connection at a time.
- Tagged nftables rules permit only the required hotspot and vehicle traffic.
  They are reconciled after firewall reloads and removed when the service is
  disabled or stopped.
- Administrative HTTP is available only through the group-restricted
  `/run/mgu-diag-link/control.sock` Unix socket.
- Frames, queues, discovery attempts, and timeouts are bounded. Requests are
  never replayed automatically after a lost connection.
- Status and diagnostic exports exclude VINs, serial numbers, and raw vehicle
  replies.

The forwarding policy permits UDS services `01`, `09`, `19`, `1A`,
`21`, and `22`; default or extended diagnostic sessions; tester-present;
and a small allowlist of BMW read setup operations required for DME metadata.
The allowlisted dynamic-DID windows and metadata routines are exact byte
sequences. Other routines, memory requests, coding, clearing, actuator
control, security access, ECU reset, and programming requests receive a
negative response without reaching the vehicle backend.

When an ENET gateway does not answer discovery, the service can use ID7's TASU
provider. It accepts only a syntactically valid VIN returned by the vehicle,
serializes requests through a local lease, filters replies by ECU and echoed
identifier, and does not synthesize a successful ECU response.

> [!WARNING]
> This boundary reduces risk but cannot make an arbitrary diagnostic client or
> vehicle safe. A permitted request reaches the real vehicle backend. Validate
> compatibility before relying on Diag Link for service or recovery work.

## Build and validation

From the repository root:

```sh
go -C native/diag-link test ./...
node tools/build_diag_link.js
node tests/diag_link.test.js
```

`tools/build_diag_link.js` cross-compiles a static Linux amd64 binary with
`-trimpath`, strips build metadata, updates its SHA-256, and records a source
fingerprint in `prebuilt/component.json`. The tests reject stale source or binary
metadata, and the Diag Link workflow rebuilds the binary and compares it. The same
workflow sends real packets through the nftables rules in an empty namespace.

The test suite covers protocol parsing, operation allowlisting, single-client
ownership, subnet and interface confinement, firewall lifecycle, Unix-socket
permissions, redacted exports, TASU request serialization, reply matching,
timeouts, cancellation, and shutdown cleanup. Loopback tests exercise ENET
discovery, keepalive exchange, and fault and data reads. BM3 compatibility varies
by vehicle and software version. BimmerLink still needs validation with a real
vehicle and phone.

## Diagnosing a failed connection on iDrive 7

The discovery counter increments only for the expected empty HSFZ vehicle
identification request from the hotspot subnet. It does not identify the
sending application. A reply requires a validated vehicle identity. A count
of received requests with zero answers can therefore result from a failed
vehicle route even when the hotspot input is working. The discovery write
failure counter identifies a separate local socket failure after resolution.
An accepted TCP connection confirms only the socket and peer checks.

`Check route` runs a bounded discovery and VIN probe independently of a phone.
With the TASU route, the service first checks the provider and then attempts
the existing read-only VIN request (functional address, DME, gateway).
The subscription counter records a completed registration call. The callback
counter records native deliveries before ownership, format and ECU filtering.
`REQUEST_PENDING` is a method verdict. An ECU response is evidenced separately
by the matching response metadata, including a negative response when supplied.
A functional VIN probe without a response is a timeout. A fresh failed route
check invalidates the previous identity cache.

The observed G21 trace establishes a failed route check and no discovery
reply. It does not establish why TASU was silent. The worker uses the same
known method, event, instance, and framing as the shared MGU diagnostic
client, but runs as a standalone process under the installed app UID. SDK
event delivery and vehicle routing require verification on the target.
TASU forwards selected UDS operations and provides a virtual HSFZ endpoint
with a validated VIN. Vendor adapter discovery and full gateway behavior
require separate implementations and evidence.

### Read-only vehicle verification

With the vehicle parked, run these on the MGU over your existing SSH access.
Use the interface and IPv4 shown by the app if they differ from the defaults.
Run the capture while attempting one connection from the phone, then stop it
with Ctrl+C. The capture command prints packet metadata without payloads.

```sh
systemctl status mgu-diag-link.service --no-pager
journalctl -u mgu-diag-link.service -n 100 --no-pager
ip -4 addr show dev wlan_bridge
ss -lnt '( sport = :6801 )'
ss -lnu '( sport = :6811 )'
nft list table ip filter | grep mgu-diag-link
tcpdump -ni wlan_bridge 'udp port 6811 or tcp port 6801'
curl --unix-socket /run/mgu-diag-link/control.sock http://localhost/status
curl --max-time 95 --unix-socket /run/mgu-diag-link/control.sock -X POST http://localhost/probe
curl --unix-socket /run/mgu-diag-link/control.sock http://localhost/export -o /tmp/diag-link-diagnostics.json
```

Copy the redacted export over the same SSH connection. Check the route
without any connected tester first. Compare the subscription and callback
counts before and after the probe. Then connect MotorScope from the same
IPv4 subnet using the displayed MGU address and read faults from a known
ECU. Record the accepted TCP connection and delivered response separately.
For BimmerLink, record the exact adapter profile and whether it produces
discovery, TCP, and an actual diagnostic request. Wireless CarPlay and
cellular status do not establish an app's local network route. The xA Ultra
profile remains unverified with this generic endpoint.

### 1.2.3 reconnects and silent ECUs

A diagnostic client that reconnects from the same IPv4 address while its
previous connection is still open replaces that connection after it has been
closed (at most 3 s); other hotspot peers are still rejected. The TASU session
is shared between successive clients; each client gets its own view, and
frames left from an earlier client are flushed on attach. A request that gets
no ECU answer within 6 s (10 s after a pending reply) ends without a reply
instead of stopping the session.

### 1.2.2 per-request transport rejection

When TASU answers a request with a transport rejection (header byte 2 is
`0x7F`), only that request ends: the client already has or still gets the
HSFZ acknowledgement and no ECU reply, as with an absent ECU behind a real
gateway. The private VIN probe still fails on it. The relay key is `rid`,
because helper trace messages use `sid` for the UDS service ID.

### 1.2.1 BimmerLink dynamic DIDs

BimmerLink live data clears a dynamic DID (`2C 03 F3xx`), defines it from
ordinary source DIDs (`2C 01 F3xx [DID position size]...`, at most 64
entries, no nested F3xx sources) and reads it with `22 F3xx`. These volatile
definitions are allowed on every ECU. Clear-all and define-by-memory-address
remain blocked except for the observed BM3 forms.

### 1.2.0 TASU app relay

The 1.1.x standalone helper was started by this root service under the app
UID. On the G21 it received TASU verdicts but zero `sendTasuResponse`
callbacks, while TASU apps started by MainApp receive their replies. In
1.2.0 the Diag Link app connects to the group-restricted
`/run/mgu-diag-link/tasu-relay.sock` and runs each request with the same
session code (`tasu-worker.js`, kept byte-identical in the app). The service
records `tasu_app_connected` / `tasu_app_disconnected`, and status reports
`appRelay` and `tasuRoute` (`app` or `helper`). The helper is used only when
the app is not connected.

As soon as both the app and the hotspot are there, whichever comes last, and no
client is active, the service resolves the vehicle identity once. A validated TASU identity is
cached until the hotspot binding, the app relay or the TASU transport ends.
A real ENET gateway is still re-discovered after 30 seconds.

### 1.1.3 discovery and retry behavior

A validated cached identity can answer consecutive discovery datagrams.
Invalid local datagrams are counted separately. A failed automatic route
check is cached for 30 seconds, so repeated discovery or TCP connection
attempts do not restart the full VIN sequence immediately. The manual route
check can retry immediately. TCP does not start a second TASU VIN sequence
when route resolution already failed.

A TASU reply timeout now records whether any native callback was received
while the request owned the stream. Callback presence alone does not prove
a matching ECU response. The G21 evidence still shows zero callbacks, so
the cause of missing native event delivery requires a vehicle or SDK trace.

## License

Developed from the OBD Bridge service by Noahbg (MIT). See [LICENSE](LICENSE).
