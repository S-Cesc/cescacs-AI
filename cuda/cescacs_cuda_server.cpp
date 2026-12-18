#include "cescacs_soa.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr uint32_t MAX_BATCH_SCORES = 65536;

void sendAll(int fd, const void* data, size_t len) {
  const auto* ptr = static_cast<const uint8_t*>(data);
  size_t sent = 0;
  while (sent < len) {
    ssize_t n = ::send(fd, ptr + sent, len - sent, 0);
    if (n <= 0) break;
    sent += static_cast<size_t>(n);
  }
}

void sendHttpResponse(
    int fd,
    int statusCode,
    const char* statusText,
    const char* contentType,
    const void* body,
    size_t bodyLen,
    const std::string& extraHeaders = "") {
  char header[1024];
  int hLen = std::snprintf(
      header,
      sizeof(header),
      "HTTP/1.1 %d %s\r\n"
      "Content-Type: %s\r\n"
      "Content-Length: %zu\r\n"
      "Access-Control-Allow-Origin: *\r\n"
      "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
      "Access-Control-Allow-Headers: Content-Type\r\n"
      "Access-Control-Expose-Headers: X-Cuda-Kernel-Us, X-Cuda-Device\r\n"
      "Connection: close\r\n"
      "%s\r\n",
      statusCode,
      statusText,
      contentType,
      bodyLen,
      extraHeaders.c_str());

  if (hLen > 0) {
    sendAll(fd, header, static_cast<size_t>(hLen));
  }
  if (body && bodyLen > 0) {
    sendAll(fd, body, bodyLen);
  }
}

size_t parseContentLength(const std::string& headers) {
  std::string lower = headers;
  std::transform(lower.begin(), lower.end(), lower.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  size_t pos = lower.find("content-length:");
  if (pos == std::string::npos) return 0;
  pos += 15;
  while (pos < lower.size() && (lower[pos] == ' ' || lower[pos] == '\t')) ++pos;
  return static_cast<size_t>(std::strtoull(lower.c_str() + pos, nullptr, 10));
}

void handleClient(int clientFd, cescacs::CudaEvaluatorContext& ctx) {
  std::string buffer;
  buffer.reserve(4096);

  char chunk[4096];
  size_t headerEnd = std::string::npos;
  while (headerEnd == std::string::npos) {
    ssize_t n = ::recv(clientFd, chunk, sizeof(chunk), 0);
    if (n <= 0) {
      ::close(clientFd);
      return;
    }
    buffer.append(chunk, static_cast<size_t>(n));
    headerEnd = buffer.find("\r\n\r\n");
    if (buffer.size() > 65536 && headerEnd == std::string::npos) {
      ::close(clientFd);
      return;
    }
  }

  const std::string headers = buffer.substr(0, headerEnd);
  const size_t bodyOffset = headerEnd + 4;
  const size_t contentLength = parseContentLength(headers);

  while (buffer.size() - bodyOffset < contentLength) {
    ssize_t n = ::recv(clientFd, chunk, sizeof(chunk), 0);
    if (n <= 0) break;
    buffer.append(chunk, static_cast<size_t>(n));
  }

  // Parse request line
  size_t firstCrLf = headers.find("\r\n");
  std::string requestLine =
      firstCrLf == std::string::npos ? headers : headers.substr(0, firstCrLf);

  if (requestLine.rfind("OPTIONS ", 0) == 0) {
    sendHttpResponse(clientFd, 204, "No Content", "text/plain", nullptr, 0);
    ::close(clientFd);
    return;
  }

  if (requestLine.rfind("GET /health", 0) == 0) {
    auto tel = ctx.getTelemetry();
    char json[768];
    int len = std::snprintf(
        json,
        sizeof(json),
        "{\"ok\":%s,\"deviceName\":\"%s\",\"multiProcessorCount\":%d,"
        "\"computeCapability\":\"%d.%d\",\"totalGlobalMemBytes\":%llu}",
        tel.available ? "true" : "false",
        tel.deviceName,
        tel.multiProcessorCount,
        tel.computeMajor,
        tel.computeMinor,
        static_cast<unsigned long long>(tel.totalGlobalMemBytes));
    sendHttpResponse(clientFd, 200, "OK", "application/json", json, static_cast<size_t>(len));
    ::close(clientFd);
    return;
  }

  if (requestLine.rfind("POST /evaluate-batch", 0) == 0) {
    const auto* bodyPtr = reinterpret_cast<const uint8_t*>(buffer.data() + bodyOffset);
    const size_t bodyLen = std::min(contentLength, buffer.size() - bodyOffset);

    if (bodyLen < sizeof(cescacs::PacketHeader)) {
      const char* err = "{\"error\":\"Missing CESC packet\"}";
      sendHttpResponse(clientFd, 400, "Bad Request", "application/json", err, std::strlen(err));
      ::close(clientFd);
      return;
    }

    cescacs::PacketHeader hdr{};
    std::memcpy(&hdr, bodyPtr, sizeof(hdr));
    if (hdr.batchSize > MAX_BATCH_SCORES) {
      const char* err = "{\"error\":\"Batch size exceeds 65536 limit\"}";
      sendHttpResponse(clientFd, 400, "Bad Request", "application/json", err, std::strlen(err));
      ::close(clientFd);
      return;
    }

    std::vector<int32_t> scores(std::max<uint32_t>(hdr.batchSize, 1U), 0);
    auto evalRes = ctx.evaluatePacket(bodyPtr, bodyLen, scores.data(), MAX_BATCH_SCORES);
    if (!evalRes.ok) {
      std::string errJson = std::string("{\"error\":\"") + evalRes.error + "\"}";
      sendHttpResponse(clientFd, 400, "Bad Request", "application/json",
                       errJson.data(), errJson.size());
      ::close(clientFd);
      return;
    }

    auto tel = ctx.getTelemetry();
    char extra[384];
    std::snprintf(extra, sizeof(extra),
                  "X-Cuda-Kernel-Us: %llu\r\nX-Cuda-Device: %s\r\n",
                  static_cast<unsigned long long>(evalRes.kernelMicros),
                  tel.deviceName);
    sendHttpResponse(
        clientFd,
        200,
        "OK",
        "application/octet-stream",
        scores.data(),
        hdr.batchSize * sizeof(int32_t),
        extra);
    ::close(clientFd);
    return;
  }

  const char* notFound = "{\"error\":\"Not found\"}";
  sendHttpResponse(clientFd, 404, "Not Found", "application/json",
                   notFound, std::strlen(notFound));
  ::close(clientFd);
}

} // namespace

int main(int argc, char** argv) {
  int port = 8787;
  if (const char* envPort = std::getenv("CESCACS_CUDA_PORT")) {
    port = std::atoi(envPort);
  }
  if (argc > 1) {
    port = std::atoi(argv[1]);
  }

  cescacs::CudaEvaluatorContext ctx(4096);
  auto tel = ctx.getTelemetry();
  std::printf("C'escacs CUDA Evaluator Server\n");
  std::printf("  GPU Available : %s\n", tel.available ? "YES" : "NO");
  std::printf("  Device        : %s (SM %d.%d, %d SMs)\n",
              tel.deviceName, tel.computeMajor, tel.computeMinor, tel.multiProcessorCount);
  std::printf("  Listening on  : http://127.0.0.1:%d\n", port);

  int serverFd = ::socket(AF_INET, SOCK_STREAM, 0);
  if (serverFd < 0) {
    std::perror("socket");
    return 1;
  }

  int opt = 1;
  ::setsockopt(serverFd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = INADDR_ANY;
  addr.sin_port = htons(static_cast<uint16_t>(port));

  if (::bind(serverFd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
    std::perror("bind");
    ::close(serverFd);
    return 1;
  }

  if (::listen(serverFd, 64) < 0) {
    std::perror("listen");
    ::close(serverFd);
    return 1;
  }

  while (true) {
    int clientFd = ::accept(serverFd, nullptr, nullptr);
    if (clientFd < 0) continue;
    handleClient(clientFd, ctx);
  }

  ::close(serverFd);
  return 0;
}
