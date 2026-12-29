RINDR render computer (Linux)
=============================

Start rindr-render.sh (double-click in the file manager, "Run"/"Execute"): RINDR opens in a window of its own – like
RINDR-Render.exe on Windows (clients/windows). No terminal needed; messages go to
~/.local/share/rindr-render/log.txt (node: log-node.txt, manager: log-manager.txt), or to the terminal it was started
from. Errors appear as a dialog. Closing the last RINDR window ends the program.
Requirements: Python 3, a Chromium browser with WebGPU (on Linux via Vulkan – the program switches it on), a current
graphics driver with Vulkan.

This computer as a render computer for another device: in RINDR, Settings > Distributed Rendering > "This computer as a
render computer", paste the other device's pairing link, "Open" (several one after another as well) – or start
./rindr-render.sh "<link>":

  A) Remote 3D window: this computer computes the 3D window, the interface runs on another device and receives the
     picture as video.
  B) Distributed rendering (render slave): this computer renders buckets of a picture that another computer (the
     master) renders.

A link of an unknown address does not open itself: RINDR takes only the pairing code and opens it
on its own RINDR address (--base).
Both devices in the same local network.

A) Remote 3D window
1. On the device with the interface, open RINDR with ?remote. "Connect to the render computer" appears with a
   link.
2. Paste the link into RINDR on this computer (see above). A window of its own opens RINDR as the render computer and
   shows an answer code.
3. Enter the answer code in the interface, "Connect".

B) Distributed rendering
1. On the master: Settings > Distributed Rendering > "Pair computer …" – a link appears (if the master runs as a
   remote 3D window, in the interface's settings).
2. Paste the link into RINDR on this computer. The window shows the render client and an answer code.
3. Enter the answer code at the master, "Connect". When rendering with "Render distributed" it gets buckets.
One computer can be engine (A) and render slave (B) at the same time – paste both links.

R) Render node (no links)
Start ./rindr-render.sh --node. The computer announces itself in the network; RINDR viewers (RINDR-Render.exe or
rindr-render.sh without arguments) find and pair it by themselves: Settings > Distributed Rendering > "Render nodes in
the network". Farm password: --farm <password> on the nodes and the viewers. A firewall must let UDP and TCP 39840
through in the local network. The node window may be covered, but not minimised.

M) Render manager
Start ./rindr-render.sh --manager (with --farm if the nodes have a password). It brokers the render nodes to RINDR in an
ordinary browser: there, Settings > Distributed Rendering > "Render manager", enter this computer's address. A firewall
must let TCP 39841 through in the local network. More in the README.txt of the Windows version (M).

H) HQ accelerator (hardware ray tracing)
High Quality is computed with the graphics card's ray tracing cores instead of in the browser: about twice as fast, several
times with glass and caustics. It has to be built once: native/build.sh (needs g++, git, Python 3 with venv, curl; downloads
its tools into ~/.cache/rindr-build, installs nothing on the system; the result is in accel/). From then on every window of
this program uses it by itself; render nodes and render slaves too. For RINDR in an ordinary browser tab:
./rindr-render.sh --service, switch on Settings > Path tracing > "HQ accelerator" and reload the page.
Requirements: a graphics card with hardware ray tracing and a driver with Vulkan 1.3 and VK_KHR_ray_query. Without them,
or without the build, High Quality runs in the browser as usual. The first picture of a new kind of scene comes from the
browser until the kernel is translated (some seconds); translated kernels are kept in ~/.cache/rindr-render/kernels.
--no-accelerator starts without it.

Node and manager need a RINDR version that knows the Linux starter: without --base the program loads the public
address; another one with --base <address> (e.g. your own server).

Options: --base https://<other RINDR address>/ loads RINDR from there (with a link: if this computer cannot reach the
other side's address); --gpus lists the graphics cards; --print only shows the browser command; --unsafe-webgpu for
browsers that offer WebGPU only with --enable-unsafe-webgpu (older versions); --help.
Browser: the first Chromium browser found, or RINDR_BROWSER=<program>.
