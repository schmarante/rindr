// WebSocket server on 127.0.0.1 for the accelerator protocol (service.cpp): one connection at a time, binary and text
// messages (fragmented ones assembled), ping/pong, close. Only pages of allowed origins may connect – a local service is
// an attack surface for every web page the browser opens (allowedOrigin: exact origins, "http://localhost:*" style
// entries for any port).
#pragma once
#include <cstdint>
#include <atomic>
#include <functional>
#include <mutex>
#include <string>
#include <vector>

namespace ws {

struct Message {
    bool binary = false;
    std::vector<uint8_t> data;
};

class Connection {
public:
    explicit Connection(uintptr_t sock) : s(sock) {}
    ~Connection();
    // next message (false: closed)
    bool receive(Message& out);
    bool sendBinary(const void* data, size_t size);
    bool sendText(const std::string& text);
    void close();
    uintptr_t socket() const { return s; }
    std::string origin;
    uint64_t maxMessage = ~0ull;   // bytes of one message (more: closed)

private:
    uintptr_t s;
    std::atomic<bool> closed{ false };
    std::mutex sendLock;
    bool sendFrame(uint8_t opcode, const void* data, size_t size);
    bool readExact(void* buf, size_t size);
};

class Server {
public:
    // listen on 127.0.0.1:port (network: on every address of this computer); false when the port is taken
    bool listen(uint16_t port, bool network = false);
    // waits for the next connection that passes the handshake and the origin check (nullptr: server closed)
    Connection* accept();
    void close();
    std::vector<std::string> allowedOrigins;   // exact or "scheme://host:*"; "*": any page
    std::function<bool(const std::string&)> alsoAllowed;   // origins added while it runs
    std::string path = "/rindr";

private:
    uintptr_t ls = ~(uintptr_t)0;
    bool originAllowed(const std::string& origin) const;
};

}  // namespace ws
