// WebSocket server (ws.h) – Winsock, SHA-1 of the handshake from Windows' crypto API (bcrypt), base64 from crypt32.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <algorithm>
#include <cstring>
#include <cstdio>
#include "ws.h"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "crypt32.lib")

namespace ws {

static std::string lower(std::string s) { std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return (char)tolower(c); }); return s; }

static std::string acceptKey(const std::string& key) {
    std::string in = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    unsigned char hash[20] = {};
    BCryptHash(BCRYPT_SHA1_ALG_HANDLE, nullptr, 0, (PUCHAR)in.data(), (ULONG)in.size(), hash, sizeof hash);
    DWORD len = 0;
    CryptBinaryToStringA(hash, sizeof hash, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &len);
    std::string out(len, '\0');
    CryptBinaryToStringA(hash, sizeof hash, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, out.data(), &len);
    out.resize(len);
    return out;
}

bool Server::listen(uint16_t port) {
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) { fprintf(stderr, "no socket (%d)\n", WSAGetLastError()); return false; }
    BOOL exclusive = TRUE;
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char*)&exclusive, sizeof exclusive);
    sockaddr_in a = {};
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);   // this computer only
    if (bind(s, (sockaddr*)&a, sizeof a) != 0 || ::listen(s, 4) != 0) {
        closesocket(s);
        return false;
    }
    ls = (uintptr_t)s;
    return true;
}

void Server::close() {
    if (ls != ~(uintptr_t)0) { closesocket((SOCKET)ls); ls = ~(uintptr_t)0; }
}

bool Server::originAllowed(const std::string& origin) const {
    if (alsoAllowed && alsoAllowed(origin)) return true;
    std::string o = lower(origin);
    for (auto& allowed : allowedOrigins) {
        std::string a = lower(allowed);
        if (a.size() > 2 && a.compare(a.size() - 2, 2, ":*") == 0) {
            std::string base = a.substr(0, a.size() - 2);
            // the host itself, or the host with any port
            if (o == base || (o.compare(0, base.size(), base) == 0 && o.size() > base.size() && o[base.size()] == ':')) return true;
        } else if (o == a) return true;
    }
    return false;
}

Connection* Server::accept() {
    for (;;) {
        SOCKET c = ::accept((SOCKET)ls, nullptr, nullptr);
        if (c == INVALID_SOCKET) return nullptr;
        BOOL nodelay = TRUE;
        setsockopt(c, IPPROTO_TCP, TCP_NODELAY, (const char*)&nodelay, sizeof nodelay);
        // the handshake: HTTP headers up to the empty line
        std::string req;
        char buf[1024];
        while (req.find("\r\n\r\n") == std::string::npos && req.size() < 16384) {
            int n = recv(c, buf, sizeof buf, 0);
            if (n <= 0) break;
            req.append(buf, n);
        }
        auto header = [&](const char* name) {
            std::string l = lower(req), key = std::string("\r\n") + lower(name) + ":";
            size_t at = l.find(key);
            if (at == std::string::npos) return std::string();
            size_t start = at + key.size(), end = req.find("\r\n", start);
            std::string v = req.substr(start, end - start);
            v.erase(0, v.find_first_not_of(" \t"));
            v.erase(v.find_last_not_of(" \t") + 1);
            return v;
        };
        std::string key = header("sec-websocket-key"), origin = header("origin");
        bool upgrade = lower(header("upgrade")) == "websocket" && !key.empty();
        bool pathOk = req.compare(0, 4 + path.size(), "GET " + path) == 0;
        if (!upgrade || !pathOk || !originAllowed(origin)) {
            const char* reply = !originAllowed(origin) && upgrade ? "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                                                   : "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            send(c, reply, (int)strlen(reply), 0);
            if (upgrade && !originAllowed(origin)) fprintf(stderr, "refused a page of %s (not an allowed origin)\n", origin.empty() ? "unknown origin" : origin.c_str());
            closesocket(c);
            continue;
        }
        std::string reply = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acceptKey(key) + "\r\n\r\n";
        send(c, reply.data(), (int)reply.size(), 0);
        auto* conn = new Connection((uintptr_t)c);
        conn->origin = origin;
        return conn;
    }
}

Connection::~Connection() { close(); }

void Connection::close() {
    if (closed) return;
    closed = true;
    closesocket((SOCKET)s);
}

bool Connection::readExact(void* buf, size_t size) {
    char* p = (char*)buf;
    while (size > 0) {
        int n = recv((SOCKET)s, p, (int)std::min<size_t>(size, 1 << 20), 0);
        if (n <= 0) return false;
        p += n;
        size -= (size_t)n;
    }
    return true;
}

bool Connection::receive(Message& out) {
    out.data.clear();
    bool started = false;
    for (;;) {
        uint8_t h[2];
        if (closed || !readExact(h, 2)) return false;
        bool fin = h[0] & 0x80;
        uint8_t op = h[0] & 0x0f;
        bool masked = h[1] & 0x80;
        uint64_t len = h[1] & 0x7f;
        if (len == 126) { uint8_t e[2]; if (!readExact(e, 2)) return false; len = ((uint64_t)e[0] << 8) | e[1]; }
        else if (len == 127) { uint8_t e[8]; if (!readExact(e, 8)) return false; len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | e[i]; }
        uint8_t mask[4] = {};
        if (masked && !readExact(mask, 4)) return false;
        std::vector<uint8_t> payload((size_t)len);
        if (len && !readExact(payload.data(), (size_t)len)) return false;
        if (masked) for (size_t i = 0; i < payload.size(); i++) payload[i] ^= mask[i & 3];
        if (op == 0x8) { sendFrame(0x8, nullptr, 0); close(); return false; }
        if (op == 0x9) { sendFrame(0xA, payload.data(), payload.size()); continue; }
        if (op == 0xA) continue;
        if (op == 0x1 || op == 0x2) { out.binary = op == 0x2; started = true; out.data = std::move(payload); }
        else if (op == 0x0 && started) out.data.insert(out.data.end(), payload.begin(), payload.end());
        if (fin && started) return true;
    }
}

bool Connection::sendFrame(uint8_t opcode, const void* data, size_t size) {
    if (closed) return false;
    uint8_t h[10];
    size_t hl = 2;
    h[0] = 0x80 | opcode;
    if (size < 126) h[1] = (uint8_t)size;
    else if (size < 65536) { h[1] = 126; h[2] = (uint8_t)(size >> 8); h[3] = (uint8_t)size; hl = 4; }
    else { h[1] = 127; for (int i = 0; i < 8; i++) h[2 + i] = (uint8_t)((uint64_t)size >> (56 - 8 * i)); hl = 10; }
    if (send((SOCKET)s, (const char*)h, (int)hl, 0) != (int)hl) return false;
    const char* p = (const char*)data;
    while (size > 0) {
        int n = send((SOCKET)s, p, (int)std::min<size_t>(size, 1 << 20), 0);
        if (n <= 0) return false;
        p += n;
        size -= (size_t)n;
    }
    return true;
}

bool Connection::sendBinary(const void* data, size_t size) { return sendFrame(0x2, data, size); }
bool Connection::sendText(const std::string& text) { return sendFrame(0x1, text.data(), text.size()); }

}  // namespace ws
