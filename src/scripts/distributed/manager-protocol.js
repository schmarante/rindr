// Render manager (docs/distributed.md "Render-Manager"): a computer running RINDR-Render.exe --manager knows the render
// nodes in the network (its program finds them – clients/windows/native/farm.h) and brokers them to viewers: a viewer
// (the app in a browser, an embedded player) renders a picture distributed as the master – buckets, the picture, the
// denoiser, every node's status are its own – and gets the free nodes for the job through the manager: its WebRTC
// offer goes to a node through the manager's program, the node's answer comes back, the connection is viewer ↔ node
// (data channel, as with a pairing link). After the job the viewer closes them: the nodes are free for others.
// The viewer reaches the manager over a WebSocket (MANAGER_PORT, MANAGER_PATH – a private address or a .local name: the
// browser asks its user once whether the page may reach the local network); the program relays the messages to the
// manager page (clients/windows/native/manager.h – frames with the viewer's id).
//
//   manager → viewer  welcome   { name, nodes }      nodes: [{ id, name, gpu, rt, address, busy, user }]
//                     nodes     { nodes }            whenever the list changes
//                     paired    { req, answer } | { req, error }
//   viewer → manager  pair      { req, node, offer } the viewer's WebRTC offer for this node
//                     progress  { done, total }      buckets of its job (the manager's overview); { done: -1 }: over

export const MANAGER_PORT = 39841;
export const MANAGER_PATH = '/rindr-manager';

/** WebSocket address of a manager: "192.168.1.10", "render-pc.local", with ":port" or a ws:// address as given */
export function managerUrl(address) {
    const a = String(address || '').trim();
    if (!a) return '';
    if (/^wss?:\/\//i.test(a)) return a;
    const host = /:\d+$/.test(a) || a.startsWith('[') ? a : `${a}:${MANAGER_PORT}`;
    return `ws://${host}${MANAGER_PATH}`;
}
