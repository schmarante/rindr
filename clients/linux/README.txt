RINDR render computer (Linux)
=============================

rindr-render.sh turns this computer into a render computer – depending on the link you give it (like RINDR-Render.exe
on Windows, clients/windows):

  A) Remote 3D window: this computer computes the 3D window, the interface runs on another device and receives the
     picture as video.
  B) Distributed rendering (render slave): this computer renders buckets of a picture that another computer (the
     master) renders.

Both devices in the same local network.

A) Remote 3D window
1. On the device with the interface, open RINDR with ?remote. "Connect to the render computer" appears with a
   link.
2. Start ./rindr-render.sh here and paste the link (or: ./rindr-render.sh "<link>"). A window of its own opens
   RINDR as the render computer and shows an answer code.
3. Enter the answer code in the interface, "Connect".

B) Distributed rendering
1. On the master: Settings > Distributed Rendering > "Pair computer …" – a link appears (if the master runs as a
   remote 3D window, in the interface's settings).
2. Start ./rindr-render.sh here with the link. The window shows the render client and an answer code.
3. Enter the answer code at the master, "Connect". When rendering with "Render distributed" it gets buckets.
One computer can be engine (A) and render slave (B) at the same time – start it twice (separate profiles).

Options: --base https://<other RINDR address>/ loads the page from there (if this computer cannot reach the other
side's address); --gpus lists the graphics cards; --print only shows the browser command. Browser: the first
Chromium browser found, or RINDR_BROWSER=<program>.

The window may be covered, but not minimised. Requirements: a Chromium browser with WebGPU (on Linux via Vulkan – the
script switches it on), a current graphics driver with Vulkan.
