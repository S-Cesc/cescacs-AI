#include "cescacs_soa.h"

#include <cuda_runtime.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <mutex>

namespace cescacs {

namespace {

__constant__ int32_t d_material[10]; // index 0 = 0, indices 1..9 = P..K
__constant__ int32_t d_three_bishop_bonus;
__constant__ int32_t d_center_bonus_per_ring;
__constant__ int32_t d_mobility_weight;
__constant__ int32_t d_king_mobility_weight;
__constant__ int32_t d_own_court_weight;
__constant__ int32_t d_soft_pin_penalty_weight;
__constant__ int32_t d_troop_structure_weight;
__constant__ int32_t d_opening_discipline_weight;
__constant__ int32_t d_endgame_pawn_weight;
__constant__ int32_t d_threat_penalty_weight;
__constant__ int32_t d_king_safety_rights_weight;

__constant__ uint8_t d_hex_color[NUM_HEXES];    // 0, 1, or 2 (line % 3)
__constant__ uint8_t d_hex_dist_f14[NUM_HEXES]; // hexDistance(F14, coord)
__constant__ uint8_t d_hex_line[NUM_HEXES];     // CTL transversal line 0..28

inline bool isValidCtlHexHost(int q, int line) {
  if (q < -7 || q > 7) return false;
  int absQ = q < 0 ? -q : q;
  if (line < absQ || line > 28 - absQ) return false;
  return (absQ & 1) == (line & 1);
}

void initHexLookupConstants() {
  static std::once_flag once;
  std::call_once(once, []() {
    uint8_t colors[NUM_HEXES]{};
    uint8_t dists[NUM_HEXES]{};
    uint8_t lines[NUM_HEXES]{};
    uint32_t idx = 0;

    // Exact same traversal order as generateCescacsBoard() in src/core/hexCoords.ts
    for (int line = 28; line >= 0; --line) {
      for (int q = -7; q <= 7; ++q) {
        if (!isValidCtlHexHost(q, line)) continue;
        if (idx < NUM_HEXES) {
          colors[idx] = static_cast<uint8_t>(((line % 3) + 3) % 3);
          int dq = q < 0 ? -q : q;
          int dl = std::abs(line - 14);
          int extra = dl > dq ? (dl - dq) / 2 : 0;
          dists[idx] = static_cast<uint8_t>(dq + extra);
          lines[idx] = static_cast<uint8_t>(line);
          ++idx;
        }
      }
    }

    cudaMemcpyToSymbol(d_hex_color, colors, sizeof(colors));
    cudaMemcpyToSymbol(d_hex_dist_f14, dists, sizeof(dists));
    cudaMemcpyToSymbol(d_hex_line, lines, sizeof(lines));
  });
}

__global__ void cescacsEvalKernel(
    const uint8_t* __restrict__ turns,
    const int16_t* __restrict__ centerPhasePct,
    const int16_t* __restrict__ mobilityDiff,
    const int16_t* __restrict__ kingMobilityDiff,
    const int16_t* __restrict__ ownCourtDiff,
    const int16_t* __restrict__ softPinDiff,
    const int16_t* __restrict__ troopStructureDiff,
    const int16_t* __restrict__ openingDisciplineDiff,
    const int16_t* __restrict__ endgamePawnDiff,
    const int16_t* __restrict__ threatPenaltyDiff,
    const int16_t* __restrict__ kingSafetyRightsDiff,
    const uint8_t* __restrict__ hexPlanes,
    int32_t* __restrict__ outScores,
    uint32_t batchSize,
    uint32_t pitch,
    uint32_t flags) {
  (void)turns;
  const uint32_t tid = blockIdx.x * blockDim.x + threadIdx.x;
  if (tid >= batchSize) return;

  int32_t score = 0;
  int32_t rawCenterScore = 0;
  uint8_t whiteBishopColors = 0;
  uint8_t blackBishopColors = 0;
  int32_t pseudoMobilityEstimate = 0;
  int32_t ownCourtProxy = 0;

  // Coalesced SoA pass: all 32 threads in a warp read consecutive bytes at hex h
  #pragma unroll 4
  for (uint32_t h = 0; h < NUM_HEXES; ++h) {
    const uint8_t cell = hexPlanes[h * pitch + tid];
    if (cell == PIECE_EMPTY) continue;

    const uint8_t piece = cell & 0x0F;
    if (piece < PIECE_P || piece > PIECE_K) continue;

    const bool isBlack = (cell & COLOR_BLACK_BIT) != 0;
    const int32_t sign = isBlack ? -1 : 1;

    const int32_t dist = static_cast<int32_t>(d_hex_dist_f14[h]);
    const int32_t ringBonus = (dist < 7 ? (7 - dist) : 0) * d_center_bonus_per_ring;

    score += sign * d_material[piece];
    rawCenterScore += sign * ringBonus;

    if (piece == PIECE_J) {
      const uint8_t colorBit = static_cast<uint8_t>(1U << d_hex_color[h]);
      if (isBlack) {
        blackBishopColors |= colorBit;
      } else {
        whiteBishopColors |= colorBit;
      }
    }

    if ((flags & 1U) == 0U) {
      static constexpr int32_t kMobilityProxy[10] = {0, 2, 4, 8, 9, 14, 12, 18, 24, 6};
      pseudoMobilityEstimate += sign * kMobilityProxy[piece];

      const uint8_t line = d_hex_line[h];
      if (line <= 8) {
        ownCourtProxy += isBlack ? -2 : 1;
      } else if (line >= 20) {
        ownCourtProxy += isBlack ? -1 : 2;
      }
    }
  }

  if (whiteBishopColors == 0x07U) score += d_three_bishop_bonus;
  if (blackBishopColors == 0x07U) score -= d_three_bishop_bonus;

  if ((flags & 1U) != 0U) {
    score += (rawCenterScore * static_cast<int32_t>(centerPhasePct[tid])) / 100;
    score += static_cast<int32_t>(mobilityDiff[tid]) * d_mobility_weight;
    score += static_cast<int32_t>(kingMobilityDiff[tid]) * d_king_mobility_weight;
    score += static_cast<int32_t>(ownCourtDiff[tid]) * d_own_court_weight;
    score += static_cast<int32_t>(softPinDiff[tid]) * d_soft_pin_penalty_weight;
    score += static_cast<int32_t>(troopStructureDiff[tid]) * d_troop_structure_weight;
    score += static_cast<int32_t>(openingDisciplineDiff[tid]) * d_opening_discipline_weight;
    score += static_cast<int32_t>(endgamePawnDiff[tid]) * d_endgame_pawn_weight;
    score += static_cast<int32_t>(threatPenaltyDiff[tid]) * d_threat_penalty_weight;
    score += static_cast<int32_t>(kingSafetyRightsDiff[tid]) * d_king_safety_rights_weight;
  } else {
    score += rawCenterScore;
    score += (pseudoMobilityEstimate / 4) * d_mobility_weight;
    score += ownCourtProxy * d_own_court_weight;
  }

  outScores[tid] = score;
}

} // namespace

struct CudaEvaluatorContext::Impl {
  std::mutex mu;
  cudaStream_t streams[2]{nullptr, nullptr};
  int activeStream = 0;

  uint32_t capacityPitch = 0;
  uint8_t* h_pinnedIn[2]{nullptr, nullptr};
  int32_t* h_pinnedOut[2]{nullptr, nullptr};
  uint8_t* d_turns = nullptr;
  int16_t* d_centerPhasePct = nullptr;
  int16_t* d_mobility = nullptr;
  int16_t* d_kingMobilityDiff = nullptr;
  int16_t* d_ownCourtDiff = nullptr;
  int16_t* d_softPinDiff = nullptr;
  int16_t* d_troopStructureDiff = nullptr;
  int16_t* d_openingDisciplineDiff = nullptr;
  int16_t* d_endgamePawnDiff = nullptr;
  int16_t* d_threatPenaltyDiff = nullptr;
  int16_t* d_kingSafetyRightsDiff = nullptr;
  uint8_t* d_hexPlanes = nullptr;
  int32_t* d_scores = nullptr;

  bool initialized = false;
  char initError[256]{};

  explicit Impl(uint32_t initialMaxBatch) {
    int count = 0;
    cudaError_t err = cudaGetDeviceCount(&count);
    if (err != cudaSuccess || count <= 0) {
      std::snprintf(initError, sizeof(initError), "No CUDA device available: %s",
                    cudaGetErrorString(err));
      return;
    }

    initHexLookupConstants();
    for (int i = 0; i < 2; ++i) {
      if (cudaStreamCreate(&streams[i]) != cudaSuccess) {
        std::snprintf(initError, sizeof(initError), "Failed to create CUDA streams");
        return;
      }
    }

    uint32_t aligned = ((initialMaxBatch + WARP_SIZE - 1) / WARP_SIZE) * WARP_SIZE;
    if (!ensureCapacity(std::max<uint32_t>(aligned, 256U))) {
      return;
    }
    initialized = true;
  }

  ~Impl() {
    releaseBuffers();
    for (int i = 0; i < 2; ++i) {
      if (streams[i]) cudaStreamDestroy(streams[i]);
    }
  }

  void releaseBuffers() {
    for (int i = 0; i < 2; ++i) {
      if (h_pinnedIn[i]) {
        cudaFreeHost(h_pinnedIn[i]);
        h_pinnedIn[i] = nullptr;
      }
      if (h_pinnedOut[i]) {
        cudaFreeHost(h_pinnedOut[i]);
        h_pinnedOut[i] = nullptr;
      }
    }
    if (d_turns) { cudaFree(d_turns); d_turns = nullptr; }
    if (d_centerPhasePct) { cudaFree(d_centerPhasePct); d_centerPhasePct = nullptr; }
    if (d_mobility) { cudaFree(d_mobility); d_mobility = nullptr; }
    if (d_kingMobilityDiff) { cudaFree(d_kingMobilityDiff); d_kingMobilityDiff = nullptr; }
    if (d_ownCourtDiff) { cudaFree(d_ownCourtDiff); d_ownCourtDiff = nullptr; }
    if (d_softPinDiff) { cudaFree(d_softPinDiff); d_softPinDiff = nullptr; }
    if (d_troopStructureDiff) { cudaFree(d_troopStructureDiff); d_troopStructureDiff = nullptr; }
    if (d_openingDisciplineDiff) { cudaFree(d_openingDisciplineDiff); d_openingDisciplineDiff = nullptr; }
    if (d_endgamePawnDiff) { cudaFree(d_endgamePawnDiff); d_endgamePawnDiff = nullptr; }
    if (d_threatPenaltyDiff) { cudaFree(d_threatPenaltyDiff); d_threatPenaltyDiff = nullptr; }
    if (d_kingSafetyRightsDiff) { cudaFree(d_kingSafetyRightsDiff); d_kingSafetyRightsDiff = nullptr; }
    if (d_hexPlanes) { cudaFree(d_hexPlanes); d_hexPlanes = nullptr; }
    if (d_scores) { cudaFree(d_scores); d_scores = nullptr; }
    capacityPitch = 0;
  }

  bool ensureCapacity(uint32_t requiredPitch) {
    if (requiredPitch <= capacityPitch) return true;
    releaseBuffers();

    const size_t maxInputBytes =
        requiredPitch * (1 + 10 * sizeof(int16_t) + NUM_HEXES);
    const size_t maxOutputBytes = requiredPitch * sizeof(int32_t);

    for (int i = 0; i < 2; ++i) {
      if (cudaMallocHost(&h_pinnedIn[i], maxInputBytes) != cudaSuccess ||
          cudaMallocHost(&h_pinnedOut[i], maxOutputBytes) != cudaSuccess) {
        std::snprintf(initError, sizeof(initError), "cudaMallocHost failed");
        releaseBuffers();
        return false;
      }
    }

    if (cudaMalloc(&d_turns, requiredPitch * sizeof(uint8_t)) != cudaSuccess ||
        cudaMalloc(&d_centerPhasePct, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_mobility, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_kingMobilityDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_ownCourtDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_softPinDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_troopStructureDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_openingDisciplineDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_endgamePawnDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_threatPenaltyDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_kingSafetyRightsDiff, requiredPitch * sizeof(int16_t)) != cudaSuccess ||
        cudaMalloc(&d_hexPlanes, requiredPitch * NUM_HEXES) != cudaSuccess ||
        cudaMalloc(&d_scores, requiredPitch * sizeof(int32_t)) != cudaSuccess) {
      std::snprintf(initError, sizeof(initError), "cudaMalloc device allocation failed");
      releaseBuffers();
      return false;
    }

    capacityPitch = requiredPitch;
    return true;
  }
};

CudaEvaluatorContext::CudaEvaluatorContext(uint32_t initialMaxBatch)
    : impl_(new Impl(initialMaxBatch)) {}

CudaEvaluatorContext::~CudaEvaluatorContext() {
  delete impl_;
}

CudaDeviceTelemetry CudaEvaluatorContext::getTelemetry() const {
  CudaDeviceTelemetry info{};
  int count = 0;
  if (cudaGetDeviceCount(&count) != cudaSuccess || count <= 0) {
    info.available = false;
    std::snprintf(info.deviceName, sizeof(info.deviceName), "None");
    return info;
  }

  int dev = 0;
  cudaGetDevice(&dev);
  cudaDeviceProp prop{};
  if (cudaGetDeviceProperties(&prop, dev) == cudaSuccess) {
    info.available = impl_->initialized;
    std::snprintf(info.deviceName, sizeof(info.deviceName), "%s", prop.name);
    info.multiProcessorCount = prop.multiProcessorCount;
    info.computeMajor = prop.major;
    info.computeMinor = prop.minor;
    info.totalGlobalMemBytes = static_cast<uint64_t>(prop.totalGlobalMem);
  }
  return info;
}

BatchEvalResult CudaEvaluatorContext::evaluatePacket(
    const uint8_t* packetBytes,
    size_t packetSize,
    int32_t* outScores,
    uint32_t maxOutScores) {
  BatchEvalResult res{};
  std::lock_guard<std::mutex> lock(impl_->mu);

  if (!impl_->initialized) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "%s", impl_->initError);
    return res;
  }

  if (packetSize < sizeof(PacketHeader) + sizeof(EvaluatorWeightsWire)) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "Truncated CESC packet header");
    return res;
  }

  PacketHeader hdr{};
  std::memcpy(&hdr, packetBytes, sizeof(hdr));
  if (hdr.magic != PACKET_MAGIC || hdr.version != PACKET_VERSION || hdr.numHexes != NUM_HEXES) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "Invalid CESC magic/version/hexes (expected v4)");
    return res;
  }
  if (hdr.batchSize == 0) {
    res.ok = true;
    return res;
  }
  if (hdr.batchSize > maxOutScores || hdr.pitch < hdr.batchSize) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "Invalid batchSize/pitch bounds");
    return res;
  }

  const size_t turnsBytes = static_cast<size_t>(hdr.pitch) * sizeof(uint8_t);
  const size_t i16Bytes = static_cast<size_t>(hdr.pitch) * sizeof(int16_t);
  const size_t planesBytes = static_cast<size_t>(hdr.pitch) * NUM_HEXES;
  const size_t expectedTotal =
      sizeof(PacketHeader) + sizeof(EvaluatorWeightsWire) +
      turnsBytes + 10 * i16Bytes + planesBytes;

  if (packetSize < expectedTotal) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "Packet smaller than expected SoA v4 payload");
    return res;
  }

  if (!impl_->ensureCapacity(hdr.pitch)) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "%s", impl_->initError);
    return res;
  }

  EvaluatorWeightsWire weights{};
  std::memcpy(&weights, packetBytes + sizeof(PacketHeader), sizeof(weights));

  int32_t matLookup[10]{};
  for (int i = 0; i < 9; ++i) matLookup[i + 1] = weights.material[i];
  cudaMemcpyToSymbol(d_material, matLookup, sizeof(matLookup));
  cudaMemcpyToSymbol(d_three_bishop_bonus, &weights.threeBishopBonus, sizeof(int32_t));
  cudaMemcpyToSymbol(d_center_bonus_per_ring, &weights.centerControlBonusPerRing, sizeof(int32_t));
  cudaMemcpyToSymbol(d_mobility_weight, &weights.mobilityWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_king_mobility_weight, &weights.kingMobilityWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_own_court_weight, &weights.ownCourtControlWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_soft_pin_penalty_weight, &weights.softPinPenaltyWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_troop_structure_weight, &weights.troopStructureWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_opening_discipline_weight, &weights.openingDisciplineWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_endgame_pawn_weight, &weights.endgamePawnWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_threat_penalty_weight, &weights.threatPenaltyWeight, sizeof(int32_t));
  cudaMemcpyToSymbol(d_king_safety_rights_weight, &weights.kingSafetyRightsWeight, sizeof(int32_t));

  const int slot = impl_->activeStream;
  impl_->activeStream ^= 1;
  cudaStream_t stream = impl_->streams[slot];

  const uint8_t* payloadPtr =
      packetBytes + sizeof(PacketHeader) + sizeof(EvaluatorWeightsWire);
  const size_t payloadBytes = turnsBytes + 10 * i16Bytes + planesBytes;
  std::memcpy(impl_->h_pinnedIn[slot], payloadPtr, payloadBytes);

  const uint8_t* pinnedTurns = impl_->h_pinnedIn[slot];
  const uint8_t* pinnedCenterPhase = pinnedTurns + turnsBytes;
  const uint8_t* pinnedMob = pinnedCenterPhase + i16Bytes;
  const uint8_t* pinnedKingMob = pinnedMob + i16Bytes;
  const uint8_t* pinnedCourt = pinnedKingMob + i16Bytes;
  const uint8_t* pinnedPin = pinnedCourt + i16Bytes;
  const uint8_t* pinnedTroop = pinnedPin + i16Bytes;
  const uint8_t* pinnedOpenDisc = pinnedTroop + i16Bytes;
  const uint8_t* pinnedEndgamePawn = pinnedOpenDisc + i16Bytes;
  const uint8_t* pinnedThreat = pinnedEndgamePawn + i16Bytes;
  const uint8_t* pinnedKingSafetyRights = pinnedThreat + i16Bytes;
  const uint8_t* pinnedPlanes = pinnedKingSafetyRights + i16Bytes;

  const auto t0 = std::chrono::steady_clock::now();

  cudaMemcpyAsync(impl_->d_turns, pinnedTurns, turnsBytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_centerPhasePct, pinnedCenterPhase, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_mobility, pinnedMob, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_kingMobilityDiff, pinnedKingMob, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_ownCourtDiff, pinnedCourt, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_softPinDiff, pinnedPin, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_troopStructureDiff, pinnedTroop, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_openingDisciplineDiff, pinnedOpenDisc, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_endgamePawnDiff, pinnedEndgamePawn, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_threatPenaltyDiff, pinnedThreat, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_kingSafetyRightsDiff, pinnedKingSafetyRights, i16Bytes, cudaMemcpyHostToDevice, stream);
  cudaMemcpyAsync(impl_->d_hexPlanes, pinnedPlanes, planesBytes, cudaMemcpyHostToDevice, stream);

  constexpr uint32_t kThreads = 256;
  const uint32_t blocks = (hdr.batchSize + kThreads - 1) / kThreads;
  cescacsEvalKernel<<<blocks, kThreads, 0, stream>>>(
      impl_->d_turns,
      impl_->d_centerPhasePct,
      impl_->d_mobility,
      impl_->d_kingMobilityDiff,
      impl_->d_ownCourtDiff,
      impl_->d_softPinDiff,
      impl_->d_troopStructureDiff,
      impl_->d_openingDisciplineDiff,
      impl_->d_endgamePawnDiff,
      impl_->d_threatPenaltyDiff,
      impl_->d_kingSafetyRightsDiff,
      impl_->d_hexPlanes,
      impl_->d_scores,
      hdr.batchSize,
      hdr.pitch,
      hdr.flags);

  cudaMemcpyAsync(
      impl_->h_pinnedOut[slot],
      impl_->d_scores,
      hdr.batchSize * sizeof(int32_t),
      cudaMemcpyDeviceToHost,
      stream);

  cudaError_t syncErr = cudaStreamSynchronize(stream);
  const auto t1 = std::chrono::steady_clock::now();

  if (syncErr != cudaSuccess) {
    res.ok = false;
    std::snprintf(res.error, sizeof(res.error), "CUDA execution error: %s",
                  cudaGetErrorString(syncErr));
    return res;
  }

  std::memcpy(outScores, impl_->h_pinnedOut[slot], hdr.batchSize * sizeof(int32_t));
  res.ok = true;
  res.kernelMicros = static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count());
  return res;
}

} // namespace cescacs
