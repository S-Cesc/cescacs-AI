#ifndef CESCACS_SOA_H
#define CESCACS_SOA_H

#include <cstddef>
#include <cstdint>

namespace cescacs {

constexpr uint32_t PACKET_MAGIC = 0x43534543U; // "CESC" little-endian ('C','E','S','C')
constexpr uint32_t PACKET_VERSION = 4U;
constexpr uint32_t NUM_HEXES = 169U;
constexpr uint32_t WARP_SIZE = 32U;

// Piece encoding stored in low 4 bits of each SoA cell byte
enum PieceCode : uint8_t {
  PIECE_EMPTY = 0,
  PIECE_P = 1,
  PIECE_E = 2,
  PIECE_J = 3,
  PIECE_N = 4,
  PIECE_G = 5,
  PIECE_R = 6,
  PIECE_V = 7,
  PIECE_D = 8,
  PIECE_K = 9
};

constexpr uint8_t COLOR_BLACK_BIT = 0x10; // 0x00 = White, 0x10 = Black

#pragma pack(push, 1)
struct PacketHeader {
  uint32_t magic;       // PACKET_MAGIC
  uint32_t version;     // PACKET_VERSION (4)
  uint32_t batchSize;   // Number of boards in batch
  uint32_t pitch;       // Warp-aligned stride (>= batchSize, multiple of 32)
  uint32_t numHexes;    // 169
  uint32_t flags;       // Bit 0: 1 if host supplied exact topological/phase features
  uint64_t reserved;    // 0
};

struct EvaluatorWeightsWire {
  int32_t material[9];               // [P, E, J, N, G, R, V, D, K]
  int32_t threeBishopBonus;          // +100 by default
  int32_t centerControlBonusPerRing; // +10 by default
  int32_t mobilityWeight;            // +2 by default
  int32_t kingMobilityWeight;        // +5 by default
  int32_t ownCourtControlWeight;     // +4 by default
  int32_t softPinPenaltyWeight;      // +25 by default
  int32_t troopStructureWeight;      // +15 by default
  int32_t openingDisciplineWeight;   // +20 by default
  int32_t endgamePawnWeight;         // +10 by default
  int32_t threatPenaltyWeight;       // +3 by default (30% of risk)
  int32_t kingSafetyRightsWeight;    // +5 by default
};
#pragma pack(pop)

static_assert(sizeof(PacketHeader) == 32, "PacketHeader must be 32 bytes");
static_assert(sizeof(EvaluatorWeightsWire) == 80, "EvaluatorWeightsWire must be 80 bytes");

struct CudaDeviceTelemetry {
  bool available;
  char deviceName[256];
  int multiProcessorCount;
  int computeMajor;
  int computeMinor;
  uint64_t totalGlobalMemBytes;
};

struct BatchEvalResult {
  bool ok;
  uint64_t kernelMicros;
  char error[256];
};

// Implemented in cescacs_eval.cu
class CudaEvaluatorContext {
 public:
  explicit CudaEvaluatorContext(uint32_t initialMaxBatch = 4096);
  ~CudaEvaluatorContext();

  CudaEvaluatorContext(const CudaEvaluatorContext&) = delete;
  CudaEvaluatorContext& operator=(const CudaEvaluatorContext&) = delete;

  CudaDeviceTelemetry getTelemetry() const;

  BatchEvalResult evaluatePacket(
      const uint8_t* packetBytes,
      size_t packetSize,
      int32_t* outScores,
      uint32_t maxOutScores);

 private:
  struct Impl;
  Impl* impl_;
};

} // namespace cescacs

#endif // CESCACS_SOA_H
