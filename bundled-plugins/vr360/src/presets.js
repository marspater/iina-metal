"use strict";

/**
 * What mpv360 can project, and how our two choices — stereo layout and
 * projection — collapse onto its single `input_projection` parameter.
 *
 * mpv360 takes the packing and the projection together: there is one enum value
 * per pair. Combinations it has no value for are simply absent from COMBINED
 * and are reported as unsupported rather than approximated — a wrong guess is
 * worse than saying so.
 *
 * The numbers are the shader's own parameter values, in its `//!PARAM` order.
 */

var INPUT = {
  equirectangular: 0,
  dual_fisheye: 1,
  dual_half_equirectangular: 2,
  half_equirectangular: 3,
  dual_vert_equirectangular: 4,
  cylindrical: 5,
  equiangular_cubemap: 6,
  dual_equiangular_cubemap: 7,
};

/** `//!PARAM eye` */
var EYE = { left: 0, right: 1, both: 2 };

/** `//!PARAM sampling` */
var SAMPLING = { linear: 0, mitchell: 1, lanczos: 2 };

/**
 * (layout, projection) → mpv360's input projection.
 *
 * Absent on purpose: monoscopic fisheye (mpv360's fisheye is always a pair),
 * over-under 180° (no vertical half-equirectangular value), and side-by-side
 * 360° (no horizontal dual equirectangular value).
 */
var COMBINED = {
  "mono|e": "equirectangular",
  "mono|he": "half_equirectangular",
  "mono|eac": "equiangular_cubemap",
  "sbs|he": "dual_half_equirectangular",
  "sbs|eac": "dual_equiangular_cubemap",
  "sbs|fisheye": "dual_fisheye",
  "tb|e": "dual_vert_equirectangular",
};

/** Projection choices offered in the menu. */
var PROJECTIONS = [
  { id: "auto", title: "Auto" },
  { id: "e", title: "360° Equirectangular", projection: "e", hFov: 360, vFov: 180 },
  { id: "he", title: "180° Equirectangular", projection: "he", hFov: 180, vFov: 180 },
  { id: "eac", title: "Equi-Angular Cubemap", projection: "eac", hFov: 360, vFov: 180 },
  { id: "fish180", title: "Fisheye 180°", projection: "fisheye", hFov: 180, vFov: 180 },
  { id: "fish190", title: "Fisheye 190° (RF5.2)", projection: "fisheye", hFov: 190, vFov: 190 },
  { id: "fish200", title: "Fisheye 200° (MKX200)", projection: "fisheye", hFov: 200, vFov: 200 },
  { id: "fish220", title: "Fisheye 220° (MKX220)", projection: "fisheye", hFov: 220, vFov: 220 },
];

/** Stereo layout choices offered in the menu. */
var LAYOUTS = [
  { id: "auto", title: "Auto" },
  { id: "sbs", title: "Side-by-Side", layout: "sbs", swapEyes: false },
  { id: "rl", title: "Side-by-Side (Right Eye First)", layout: "sbs", swapEyes: true },
  { id: "tb", title: "Over-Under", layout: "tb", swapEyes: false },
  { id: "bt", title: "Over-Under (Bottom Eye First)", layout: "tb", swapEyes: true },
  { id: "mono", title: "Monoscopic", layout: "mono", swapEyes: false },
];

function layoutTitle(layout) {
  for (var i = 0; i < LAYOUTS.length; i++) {
    if (LAYOUTS[i].layout === layout) return LAYOUTS[i].title;
  }
  return layout;
}

function projectionTitle(projection) {
  for (var i = 0; i < PROJECTIONS.length; i++) {
    if (PROJECTIONS[i].projection === projection && PROJECTIONS[i].hFov !== 190 &&
        PROJECTIONS[i].hFov !== 200 && PROJECTIONS[i].hFov !== 220) {
      return PROJECTIONS[i].title;
    }
  }
  return projection;
}

function byId(list, id) {
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].id) === String(id)) return list[i];
  }
  return null;
}

/**
 * What mpv360 needs for a given source, or why it cannot show it.
 *
 * @param {object} source `{layout, swapEyes, projection, inHFov}`
 * @param {string} eye "left" or "right"
 * @returns {{supported: boolean, input_projection?: number, eye?: number,
 *            fisheye_fov?: number|null, reason?: string}}
 */
function plan(source, eye) {
  if (!source) return { supported: false, reason: "no video" };

  var input = COMBINED[source.layout + "|" + source.projection];
  if (input === undefined) {
    return {
      supported: false,
      reason:
        "layout not supported: " +
        layoutTitle(source.layout) +
        " with " +
        projectionTitle(source.projection),
    };
  }

  // Monoscopic sources have one eye to choose from; the shader ignores the
  // parameter for them, so pin it rather than leave a misleading value.
  var chosen = source.layout === "mono" ? "left" : eye === "right" ? "right" : "left";
  // Right eye stored first is the same swap, applied to the eye we sample.
  if (source.layout !== "mono" && source.swapEyes) {
    chosen = chosen === "left" ? "right" : "left";
  }

  return {
    supported: true,
    input_projection: INPUT[input],
    eye: EYE[chosen],
    // Only the fisheye projections read it; the shader's default is 180°.
    fisheye_fov: source.projection === "fisheye" ? source.inHFov : null,
  };
}

module.exports = {
  INPUT: INPUT,
  EYE: EYE,
  SAMPLING: SAMPLING,
  COMBINED: COMBINED,
  PROJECTIONS: PROJECTIONS,
  LAYOUTS: LAYOUTS,
  byId: byId,
  plan: plan,
};
