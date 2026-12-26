// Render computers in the local network finding each other (notes/distributed.md "Stage 3: Render nodes in the network"): no pairing links to
// copy. A render node (RINDR-Render.exe --node) answers searches on UDP FARM_PORT and takes pairings on TCP FARM_PORT;
// a viewer (RINDR-Render.exe's window) searches every few seconds and lists the nodes for its page. Pairing = the
// WebRTC codes of distributed rendering carried across by the programs (offer from the master's page → the node's page
// answers), the connection itself stays page to page. A farm password (--farm) on a node: only pairings that prove it
// (HMAC-SHA256 over the offer) are taken.
#pragma once
#include <cstdint>
#include <functional>
#include <string>

namespace farm {

constexpr uint16_t FARM_PORT = 39840;

struct Node {
    std::string id, name, gpu, address;
    bool rayTracing = false, locked = false, busy = false;
    double seenAt = 0;
};

// --- node side ---
struct NodeOptions {
    std::string name, gpu, password;
    bool rayTracing = false;
    // an offer from a master: the node's page answers (code) or fails (error) – done(answerCode, error) once
    std::function<void(const std::string& offer, std::function<void(const std::string& answer, const std::string& error)> done)> pair;
    std::function<bool()> busy;   // working for a master already
};
// answers searches and takes pairings in the background (false: the ports are taken)
bool serve(const NodeOptions& options);

// --- viewer side ---
// searches in the background; onNodes(json list) whenever the nodes found change (also when one is gone)
void watch(std::function<void(const std::string& nodesJson)> onNodes);
// pairs with a node (blocking, its own thread): the master's offer → the node's answer code (or error)
bool pair(const std::string& address, const std::string& offer, const std::string& password, std::string& answer, std::string& error);

}  // namespace farm
