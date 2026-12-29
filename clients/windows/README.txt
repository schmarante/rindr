RINDR render computer
=====================

Start RINDR-Render.exe (double-click): RINDR opens in its own window and computes HQ with hardware ray tracing inside
this program (HQ accelerator). Nothing else to do – no console window, everything runs through the interface. The window
uses WebView2 (included in Windows 10/11), no browser needs to be installed; if WebView2 is missing, RINDR opens in Chrome
or Edge instead.

This computer as a render computer for another device: in RINDR, Settings > Distributed Rendering > "This computer as a
render computer", paste the other device's pairing link, "Open" (several one after another are fine):

  A) Remote 3D window: this computer computes the 3D window, the interface runs on another device (laptop,
     tablet …) and receives the picture as video.
  B) Distributed rendering (render slave): this computer renders buckets of a picture that another computer (the
     master) renders.

A link of an unknown address does not open itself: RINDR takes only the pairing code and opens it
on its own RINDR address (--base).
Both devices in the same local network. Closing the last RINDR window ends the program. The program's messages are in
%LOCALAPPDATA%\RINDR-Render\log.txt (when started from a command prompt: there).

A) Remote 3D window
1. On the device with the interface, open RINDR with ?remote (e.g. https://<RINDR address>/?remote).
   "Connect to the render computer" appears with a link.
2. Paste the link into RINDR on the render computer (see above) – or start RINDR-Render.exe "<link>".
   A window of its own opens RINDR as the render computer and shows an answer code.
3. Enter the answer code in the interface, "Connect".

B) Distributed rendering
1. On the master: Settings > Distributed Rendering > "Pair computer …" – a link appears.
2. Paste the link into RINDR on the render computer (see above). A window shows the render client and an
   answer code.
3. Enter the answer code at the master, "Connect". The computer then appears in the client list; when rendering with
   "Render distributed" (render window) it gets buckets. The scene and its model files come over the connection.
Several render slaves: RINDR-Render.exe on each computer with a link of its own ("Pair computer …" per computer).
One computer can be engine (A) and render slave (B) at the same time – paste both links.

R) Render nodes (without links)
On each render computer start RINDR-Render.exe --node (easiest as a shortcut). The computer announces itself in the
network; RINDR viewers (RINDR-Render.exe) find it on their own and pair it: Settings > Distributed Rendering >
"Render nodes in the network" ("Connect render nodes found automatically" is on). On the first start the Windows firewall
asks - allow "Private networks", otherwise the other computers do not find the node.
Farm password: --farm <password> on the nodes and the viewers - then only viewers that know it pair. Without a password
every RINDR viewer in the network may use the node. A node works for one viewer at a time. The node window may be
covered, but not minimised; closing the window ends the node.

M) Render manager (hands the render nodes to RINDR in the browser)
Start RINDR-Render.exe --manager on one computer (or RINDR-Manager.bat – --base and --farm can be entered there). It finds the render nodes (R) in the network on its own and hands
them to RINDR in a normal browser: there, Settings > Distributed Rendering > "Render manager", enter the address of the
manager computer (e.g. 192.168.1.10), then in the render window "Render over the render manager". The browser pairs the
free nodes, distributes the buckets itself (frame and name per node in the picture; "This computer renders along"
optional) and releases the nodes afterwards. An embedded player gets the address as the attribute render-manager. The
first time, the browser asks whether the page may access the local network - "Allow". The Windows firewall of the
manager computer asks about port 39841 on the first start - allow "Private networks". The manager window shows the
render nodes (free / rendering for ...), the jobs and the connected browsers; it does not render itself. If all nodes
are busy, the browser renders alone first and gets the next free node added.
Animations: in the render window "Animation" (range, fps) - the job goes to the manager, the nodes render whole
frames, the frames come back as a zip; "Continue in the background" closes the window, the zip can then be saved in the
manager window.
The manager needs a RINDR version with the render manager: without --base it loads the public address; a different
version with --base <address> (e.g. your own server, from which the viewers load RINDR as well). If the viewer reports
that the manager page does not report, exactly that is missing.

C) HQ accelerator
All windows that RINDR-Render.exe opens compute HQ through the accelerator. When a scene or a material comes up for the
first time, the program compiles the path tracer (10-20 seconds, until then the browser computes on its own), after
that HQ is about 2 times as fast, with glass, caustics or clouds 5-8 times. A graphics card with hardware ray tracing
is needed (otherwise HQ computes in the browser as usual), Windows 10 from version 2004 or Windows 11.
RINDR in a normal browser tab uses it too: start RINDR-Render.exe --service (only the accelerator, no window – a RINDR
icon in the taskbar's notification area, right-click > "Quit" ends it), in RINDR switch on Settings > Path tracing >
"HQ accelerator (RINDR-Render)", reload the page.
tint.exe, dxc.exe, dxcompiler.dll and dxil.dll belong next to RINDR-Render.exe (included in the package), and so does
WebView2Loader.dll if the package has it (then the program does not start without it).
Licences of these tools: licenses\.
--no-accelerator: everything without the accelerator. --base <address>: RINDR from another address (your own server).
--browser: RINDR in Chrome/Edge instead of its own window. --devtools: developer tools (F12) in its own window.

If this computer cannot reach the other side's address (e.g. a development server on the laptop):
   RINDR-Render.exe "<link>" --base https://<other RINDR address>/
loads the page from there (the connection runs directly between the two sides).

The render window may be covered, but not minimised.
Requirements: Windows 10/11, Chrome or Edge, a graphics card with WebGPU.

Graphics card / Remote Desktop
------------------------------
The graphics cards of this session are listed in log.txt at start (only the list, in a command prompt:
RINDR-Render.exe --gpus). If the dedicated card is missing in a Remote Desktop session: enable the group policy
"Use hardware graphics adapters for all Remote Desktop Services sessions" (gpedit.msc > Computer Configuration >
Administrative Templates > Windows Components > Remote Desktop Services > Remote Desktop Session Host > Remote Session
Environment), sign in again – or start RINDR-Render.exe directly at the computer. Two graphics cards: Settings >
System > Display > Graphics > Chrome or Edge > "High performance".
