# Network rendering

Several computers can work on one image, or one computer can render for another. Everything runs inside the local network,
directly between the computers; no server is involved. All settings are under **Settings → Distributed Rendering**.

| You want to | Use |
|---|---|
| let a second computer help, without installing anything | [Pair a computer](#pair-a-computer) |
| keep render computers permanently available | [Render nodes](#render-nodes) |
| use render nodes from an ordinary browser or an embedded player | [Render manager](#render-manager) |
| work on a laptop while a stronger computer renders the 3D window | [Remote 3D window](#remote-3d-window) |
| speed up High Quality on this computer | [HQ accelerator](#hq-accelerator) |

Render nodes, the render manager and the accelerator need the render program:

- **Windows:** `RINDR-Render.exe`, ready to run in [`clients/windows`](../clients/windows) (keep the `.exe` and `.dll` files together) – details in [`clients/windows/README.txt`](../clients/windows/README.txt)
- **Linux:** `rindr-render.sh`; the accelerator is built once with `native/build.sh` – details in [`clients/linux/README.txt`](../clients/linux/README.txt)

## Pair a computer

1. On the computer with the scene: *Pair computer …* – a link appears.
2. Open the link on the render computer. It shows an answer code.
3. Enter the answer code on the first computer, *Connect*.

Then choose *Render distributed* in the render window. The scene and its model files travel over the connection, every
computer renders buckets, and if one drops out another takes over. *Open client tab* uses a further tab of the same browser
as a client.

## Render nodes

```
RINDR-Render.exe --node [--farm <password>]
./rindr-render.sh --node [--farm <password>]
```

A node announces itself in the network. RINDR viewers started through the render program find and pair it without a link. With
a farm password only viewers that know it can use the node; without one, every RINDR viewer in the network can. A node works
for one viewer at a time. Its window may be covered but not minimised.

Ports in the local network: UDP and TCP 39840.

## Render manager

```
RINDR-Render.exe --manager [--farm <password>]
./rindr-render.sh --manager [--farm <password>]
```

A browser cannot search the network for render nodes. The manager does that and lends the free nodes to RINDR in any browser:
enter its address (e.g. `192.168.1.10`) under *Render manager*, then choose *Render over the render manager* in the render
window. The browser asks once whether the page may access the local network.

Animations are rendered here too: the nodes render whole frames, the result comes back as a zip.

Port in the local network: TCP 39841. For embedded players see [Hosting → Render manager](player/hosting.md#render-manager).

## Remote 3D window

One computer renders the 3D window, another shows the interface and receives the picture as video.

1. On the device with the interface, open RINDR with `?remote`. A link appears.
2. On the render computer, open that link – or paste it under *This computer as a render computer*. It shows an answer code.
3. Enter the answer code in the interface, *Connect*.

## HQ accelerator

The render program computes path tracing with the graphics card's hardware ray tracing: about twice as fast, 5–8 times with
glass, caustics or clouds. It works in every window the program opens. For a normal browser tab start
`RINDR-Render.exe --service` (Linux: `./rindr-render.sh --service`), switch on *Settings → Path tracing → HQ accelerator (RINDR-Render)* and reload the page.

Requirements: a graphics card with hardware ray tracing; Windows 10 (2004) or 11, or Linux with a Vulkan 1.3 driver that
offers ray queries (`VK_KHR_ray_query`) and the accelerator built (`clients/linux/native/build.sh`). Otherwise High Quality runs in the
browser as usual.

## Own server

`--base <address>` makes the render program load RINDR from your own server instead of the public address. All computers should
use the same version of RINDR.
