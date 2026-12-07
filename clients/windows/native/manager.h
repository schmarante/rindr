// The render manager's door for viewers in the network (docs/distributed.md "Render-Manager"): a WebSocket on
// MANAGER_PORT (every address of this computer, any page – the browser asks its user before a page reaches the local
// network), each viewer's messages relayed to the manager page (its channel "relay" – src/scripts/distributed/
// manager-relay.js) and back. The program only relays; queue, scenes and rendering are the page's.
//   frame both ways: u32 viewer id (little endian) · u8 kind · payload
//   kind 0 open (page ← here: JSON { address, origin }) · 1 text · 2 binary · 3 close (both ways)
#pragma once
#include <cstdint>
#include <memory>
#include "service.h"

namespace manager {

constexpr uint16_t MANAGER_PORT = 39841;

// takes viewers in the background (false: the port is taken – another manager on this computer?)
bool listen();
// the manager page's channel (again after a reload: the viewers connected before are closed – they connect anew)
void attach(std::shared_ptr<service::Link> page);

}  // namespace manager
