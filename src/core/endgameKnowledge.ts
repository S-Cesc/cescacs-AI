import { GameState, PieceColor, PieceType } from './gameState';
import { hexDistance, parseCtl } from './hexCoords';

export type McCooeyEndgameCategory =
  | 'INSUFFICIENT_DRAW'
  | 'MCCOOEY_NON_FORCING_DRAWISH'
  | 'K_D_VS_K_R_FORTRESS'
  | 'K_V_VS_K_R_ADVANTAGE'
  | 'K_D_VS_K_G_ADVANTAGE'
  | 'K_R_VS_K_MINOR_WIN'
  | 'K_GM_FORCED_MATE'
  | 'K_MAJOR_FORCED_MATE'
  | 'K_PAWN_VS_K'
  | 'STANDARD';

export interface SideMaterialProfile {
  readonly color: PieceColor;
  readonly P: number;
  readonly E: number;
  readonly J: number;
  readonly N: number;
  readonly G: number;
  readonly R: number;
  readonly V: number;
  readonly D: number;
  readonly majors: number;
  readonly minors: number;
  readonly totalNonKing: number;
  readonly canForceMateLoneKing: boolean;
  readonly isStrictInsufficientVsLoneKing: boolean;
  readonly kingHex: { q: number; line: number } | null;
  readonly pawnHexes: readonly { q: number; line: number }[];
}

export interface McCooeyEndgameAssessment {
  readonly category: McCooeyEndgameCategory;
  readonly isStrictInsufficientMaterial: boolean;
  readonly white: SideMaterialProfile;
  readonly black: SideMaterialProfile;
  /**
   * Net centipawn calibration (positive = favors White, negative = favors Black)
   * grounded in Dave McCooey's 91-hex & 169-hex C'escacs endgame computations.
   */
  readonly adjustmentCp: number;
  readonly summaryCa: string;
}

const CENTER_F14 = { q: 0, line: 14 };

function buildSideProfile(state: GameState, color: PieceColor): SideMaterialProfile {
  const counts: Record<Exclude<PieceType, 'K'>, number> = {
    P: 0,
    E: 0,
    J: 0,
    N: 0,
    G: 0,
    R: 0,
    V: 0,
    D: 0,
  };
  let kingHex: { q: number; line: number } | null = null;
  const pawnHexes: { q: number; line: number }[] = [];

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== color) continue;
    const coord = parseCtl(key);
    if (piece.type === 'K') {
      kingHex = coord;
    } else {
      counts[piece.type]++;
      if (piece.type === 'P' && coord) {
        pawnHexes.push(coord);
      }
    }
  }

  const majors = counts.R + counts.V + counts.D;
  const minors = counts.J + counts.N;
  const totalNonKing =
    counts.P + counts.E + counts.J + counts.N + counts.G + counts.R + counts.V + counts.D;

  // C'escacs official minimum mating material rule (glossary + Dave McCooey):
  // Requires either >= 1 Major (R, V, D), or Pegasus (G) + Minor (N or J), or Pawn(s).
  const canForceMateLoneKing =
    counts.P > 0 || majors >= 1 || (counts.G >= 1 && minors >= 1);

  // Strict insufficient material when no pawns exist: lone K, K + 1 minor (N or J), or K + 1 E
  const isStrictInsufficientVsLoneKing =
    counts.P === 0 &&
    majors === 0 &&
    counts.G === 0 &&
    (totalNonKing === 0 || (totalNonKing === 1 && (minors === 1 || counts.E === 1)));

  return {
    color,
    ...counts,
    majors,
    minors,
    totalNonKing,
    canForceMateLoneKing,
    isStrictInsufficientVsLoneKing,
    kingHex,
    pawnHexes,
  };
}

function kingDriveCornerBonusCp(
  attackerKing: { q: number; line: number } | null,
  defenderKing: { q: number; line: number } | null
): number {
  if (!attackerKing || !defenderKing) return 0;
  // Push lone defender King away from center F14 toward hex edge/corner and bring own King close
  const defEdgeDist = hexDistance(CENTER_F14, defenderKing); // 0..7
  const kingProximity = Math.max(0, 14 - hexDistance(attackerKing, defenderKing)); // 0..12
  return defEdgeDist * 14 + kingProximity * 6;
}

/**
 * Evaluates endgame-specific material & positional priors from:
 * "Còmput de finals, per Dave McCooey" (cescacs.orgfree.com/ca/the-corner.html)
 * and official C'escacs "Material insuficient" rules.
 */
export function assessMcCooeyEndgame(state: GameState): McCooeyEndgameAssessment {
  const w = buildSideProfile(state, 'w');
  const b = buildSideProfile(state, 'b');

  // 1. Strict Insufficient Material (mate impossible -> automatic draw 1-1)
  // Per C'escacs rules: when all pawns are gone and one side has lone K while the other has
  // only K, K+N, K+J, or K+E (or both sides have only K).
  const whiteOnlyLoneKing = w.totalNonKing === 0;
  const blackOnlyLoneKing = b.totalNonKing === 0;

  if (
    (whiteOnlyLoneKing && b.isStrictInsufficientVsLoneKing) ||
    (blackOnlyLoneKing && w.isStrictInsufficientVsLoneKing)
  ) {
    // Cancel out the bare minor/elephant material (N=400, J=300, E=200) toward exact 0 cp draw
    const rawDiffCp =
      (w.N - b.N) * 400 + (w.J - b.J) * 300 + (w.E - b.E) * 200;
    return {
      category: 'INSUFFICIENT_DRAW',
      isStrictInsufficientMaterial: true,
      white: w,
      black: b,
      adjustmentCp: -rawDiffCp,
      summaryCa: 'Material insuficient segons regles C\'escacs / McCooey (taules teòriques 1-1).',
    };
  }

  // Helper for asymmetric 1-side-vs-lone-King or symmetric 2-piece match evaluation
  const checkLoneKingCases = (
    att: SideMaterialProfile,
    def: SideMaterialProfile,
    sign: 1 | -1
  ): McCooeyEndgameAssessment | null => {
    if (def.totalNonKing !== 0) return null;

    // 2. K + N + N vs K: CANNOT force mate in 169-hex C'escacs (exception vs 91-hex Gliński/McCooey!)
    if (att.P === 0 && att.majors === 0 && att.G === 0 && att.E === 0 && att.J === 0 && att.N === 2) {
      return {
        category: 'MCCOOEY_NON_FORCING_DRAWISH',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        // Dampen +800 cp down to ~+60 cp (non-forcing draw unless blunder/stalemate trap)
        adjustmentCp: sign * -740,
        summaryCa: 'K+2N vs K: sense mat forçat en 169 hexcacs (excepció de Dave McCooey).',
      };
    }

    // 3. K + N + J vs K (0.5% mate) or K + J + J vs K (0.17% mate)
    if (
      att.P === 0 &&
      att.majors === 0 &&
      att.G === 0 &&
      att.E === 0 &&
      ((att.N === 1 && att.J === 1) || (att.N === 0 && att.J === 2))
    ) {
      const baseCp = att.N * 400 + att.J * 300;
      const residualCp = att.N === 1 ? 80 : 60;
      return {
        category: 'MCCOOEY_NON_FORCING_DRAWISH',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * -(baseCp - residualCp),
        summaryCa:
          att.N === 1
            ? 'K+N+J vs K: mat només possible en un 0.5% de posicions (McCooey).'
            : 'K+2J vs K: mat només possible en un 0.17% de posicions (McCooey).',
      };
    }

    // 4. Single Pegasus (K+G vs K) or Elephants-only / Minor+Elephants without Major or G+Minor
    if (att.P === 0 && !att.canForceMateLoneKing) {
      const approxBase =
        att.G * 800 + att.N * 400 + att.J * 300 + att.E * 200;
      const damp = Math.round(approxBase * 0.85);
      return {
        category: 'MCCOOEY_NON_FORCING_DRAWISH',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * -damp,
        summaryCa:
          'Sense peça major ni Pegàs+Menor: mat no forçable contra Rei solitari (material insuficient pràctic).',
      };
    }

    // 5. K + P vs K (1 pawn vs lone King): No opposition needed if King defends the pawn
    if (att.totalNonKing === 1 && att.P === 1 && att.pawnHexes.length === 1) {
      const pHex = att.pawnHexes[0];
      const attDist = att.kingHex ? hexDistance(att.kingHex, pHex) : 7;
      const defDist = def.kingHex ? hexDistance(def.kingHex, pHex) : 7;
      const closeDefendBonus = attDist <= 2 ? 220 : Math.max(0, 140 - attDist * 20);
      const raceBonus = attDist <= defDist ? 90 : 0;
      return {
        category: 'K_PAWN_VS_K',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * (closeDefendBonus + raceBonus),
        summaryCa:
          'K+P vs K (McCooey): corona sense necessitat d\'oposició si el Rei és prou a prop per defensar-lo.',
      };
    }

    // 6. Forced mate with G+N, G+J, or >= 1 Major (R, V, D)
    if (att.P === 0 && att.canForceMateLoneKing) {
      const isGm = att.majors === 0 && att.G >= 1 && att.minors >= 1;
      const cornerBonus = kingDriveCornerBonusCp(att.kingHex, def.kingHex);
      const category: McCooeyEndgameCategory = isGm
        ? 'K_GM_FORCED_MATE'
        : 'K_MAJOR_FORCED_MATE';
      const mateConfidence = isGm ? 150 : 120;
      return {
        category,
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * (mateConfidence + cornerBonus),
        summaryCa: isGm
          ? 'K+Pegàs+Menor vs K: mat forçat verificat per Dave McCooey.'
          : 'K+Peça Major vs K: mat forçat (empenyer Rei rival al marge per 3-0).',
      };
    }

    return null;
  };

  const wLone = checkLoneKingCases(w, b, 1);
  if (wLone) return wLone;
  const bLone = checkLoneKingCases(b, w, -1);
  if (bLone) return bLone;

  // Piece-vs-Piece 4-piece C'escacs McCooey endgames (no pawns)
  const checkPieceVsPiece = (
    att: SideMaterialProfile,
    def: SideMaterialProfile,
    sign: 1 | -1
  ): McCooeyEndgameAssessment | null => {
    if (w.P !== 0 || b.P !== 0) return null;

    // 7. K + D vs K + R: 4.3% perpetual check + 37.2% non-mate draw (~41.5% drawn!)
    if (att.totalNonKing === 1 && att.D === 1 && def.totalNonKing === 1 && def.R === 1) {
      return {
        category: 'K_D_VS_K_R_FORTRESS',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        // Pull +600 cp raw material difference down by -240 cp to reflect ~41.5% draw risk
        adjustmentCp: sign * -240,
        summaryCa: 'K+D vs K+R (McCooey): 4.3% escac perpetu + 37.2% taules sense mat.',
      };
    }

    // 8. K + V vs K + R: Wyvern/Dragon is MUCH better than Queen against a Rook!
    if (att.totalNonKing === 1 && att.V === 1 && def.totalNonKing === 1 && def.R === 1) {
      return {
        category: 'K_V_VS_K_R_ADVANTAGE',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * (180 + Math.round(kingDriveCornerBonusCp(att.kingHex, def.kingHex) / 2)),
        summaryCa: 'K+Drac vs K+R (McCooey): el Drac és molt superior a la Dama contra la Torre.',
      };
    }

    // 9. K + D vs K + G: Queen beats Pegasus decisively
    if (att.totalNonKing === 1 && att.D === 1 && def.totalNonKing === 1 && def.G === 1) {
      return {
        category: 'K_D_VS_K_G_ADVANTAGE',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * (140 + Math.round(kingDriveCornerBonusCp(att.kingHex, def.kingHex) / 2)),
        summaryCa: 'K+Dama vs K+Pegàs (McCooey): victòria de la Dama sobre el Pegàs.',
      };
    }

    // 10. K + R vs K + J (100% win) and K + R vs K + N (99.9981% win)
    if (
      att.totalNonKing === 1 &&
      att.R === 1 &&
      def.totalNonKing === 1 &&
      (def.J === 1 || def.N === 1)
    ) {
      const winBonus = def.J === 1 ? 120 : 100;
      return {
        category: 'K_R_VS_K_MINOR_WIN',
        isStrictInsufficientMaterial: false,
        white: w,
        black: b,
        adjustmentCp: sign * (winBonus + Math.round(kingDriveCornerBonusCp(att.kingHex, def.kingHex) / 2)),
        summaryCa:
          def.J === 1
            ? 'K+R vs K+J (McCooey): victòria sense excepció.'
            : 'K+R vs K+N (McCooey): victòria excepte 0.0019% escac perpetu.',
      };
    }

    return null;
  };

  const wPvP = checkPieceVsPiece(w, b, 1);
  if (wPvP) return wPvP;
  const bPvP = checkPieceVsPiece(b, w, -1);
  if (bPvP) return bPvP;

  // 11. General low-material endgame priors (when pawns are gone or scarce):
  // - If a side has Queen vs Rook(s) without Pegasus/Knights, mildly factor V>D vs R and D>V vs G
  let subtleCp = 0;
  if (w.P === 0 && b.P === 0) {
    if (w.V >= 1 && b.R >= 1 && w.D === 0 && b.V === 0 && b.D === 0) subtleCp += 40;
    if (b.V >= 1 && w.R >= 1 && b.D === 0 && w.V === 0 && w.D === 0) subtleCp -= 40;
    if (w.D >= 1 && b.G >= 1 && b.majors === 0) subtleCp += 30;
    if (b.D >= 1 && w.G >= 1 && w.majors === 0) subtleCp -= 30;
  }

  return {
    category: 'STANDARD',
    isStrictInsufficientMaterial: false,
    white: w,
    black: b,
    adjustmentCp: subtleCp,
    summaryCa: 'Final estàndard.',
  };
}
