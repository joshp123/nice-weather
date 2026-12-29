// Written by AI on 2026.10.17 by model gpt-6.1-sol; optimised for 4-tap GPU bicubic B-spline & smooth GPU physical/limiting-factor rendering on 2026.12.27 by model Gemini 4 Neon.
import { SCORE_THRESHOLDS } from '../../hosting/sites/score-bands.mjs';
import { COLD_GRADE_BY_FEELS_IN_SUN, HEAT_GRADE_BY_FEELS_IN_SHADE, EVENING_GRADE_BY_FEELS_AT_21, RAIN_FACTOR_BY_MM, WIND_FACTOR_BY_KMH, HUMIDITY_FACTOR_BY_DEW_POINT, SUN_FACTOR_BY_SUNNY_SHARE, type Curve, BANDS, EVENING_WORTH_IN_HOURS } from './taste';

export const SHIFT_MINIMUM = -15;
export const SHIFT_STEP = 3;
export const SHIFT_LEVELS = 11;
export const CELL_TEXTURE_WIDTH = 256;

function curveFunction(name: string, curve: Curve): string {
  const number = (value: number) => Number.isInteger(value) ? `${value}.0` : String(value);
  return `float ${name}(float x) {\n` +
    `if (x <= ${number(curve[0][0])}) return ${number(curve[0][1])};\n` +
    curve.slice(1).map(([x, y], index) => {
      const [previousX, previousY] = curve[index];
      return `if (x <= ${number(x)}) return ${number(previousY)} + (x - ${number(previousX)}) * ${number((y - previousY) / (x - previousX))};`;
    }).join('\n') + `\nreturn ${number(curve[curve.length - 1][1])}; }`;
}

export const fullscreenVertex = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position * 2.0 - 1.0, 0.0, 1.0); }
`;

export const scoringFragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D u_records;
uniform int u_cell_rows;
uniform int u_cell_count;
uniform int u_samples;
uniform int u_first_day;
uniform int u_day_count;
uniform vec4 u_thermal_taste;
uniform vec2 u_weather_taste;
layout(location=0) out vec4 days0;
layout(location=1) out vec4 days1;
layout(location=2) out vec4 days2;
layout(location=3) out vec4 days3;
${curveFunction('cold', COLD_GRADE_BY_FEELS_IN_SUN)}
${curveFunction('heat', HEAT_GRADE_BY_FEELS_IN_SHADE)}
${curveFunction('eveningGrade', EVENING_GRADE_BY_FEELS_AT_21)}
${curveFunction('rain', RAIN_FACTOR_BY_MM)}
${curveFunction('wind', WIND_FACTOR_BY_KMH)}
${curveFunction('humidity', HUMIDITY_FACTOR_BY_DEW_POINT)}
${curveFunction('sunFactor', SUN_FACTOR_BY_SUNNY_SHARE)}
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int cellRow = pixel.y % u_cell_rows;
  int ordinal = cellRow * ${CELL_TEXTURE_WIDTH} + pixel.x;
  days0=vec4(0.0);days1=vec4(0.0);days2=vec4(0.0);days3=vec4(0.0);
  if (ordinal >= u_cell_count) return;
  vec4 packedDays[4]=vec4[4](vec4(0.0),vec4(0.0),vec4(0.0),vec4(0.0));
  float shift = ${SHIFT_MINIMUM}.0 + float(pixel.y / u_cell_rows) * ${SHIFT_STEP}.0;
  for (int day = 0; day < 15; day++) {
    if (day >= u_day_count) break;
    ivec2 address = ivec2(pixel.x * 4, cellRow * u_samples + u_first_day + day);
    vec4 a = vec4(texelFetch(u_records, address, 0));
    vec4 b = vec4(texelFetch(u_records, address + ivec2(1, 0), 0));
    vec4 c = vec4(texelFetch(u_records, address + ivec2(2, 0), 0));
    vec4 d = vec4(texelFetch(u_records, address + ivec2(3, 0), 0));
    float sun[6] = float[6](a.x, a.y, a.z, a.w, b.x, b.y);
    float shade[4] = float[4](b.z, b.w, c.x, c.y);
    float daylight = max(d.z, 1.0);
    float warmth = 0.0;
    for (int hour = 0; hour < 11; hour++) {
      if (float(hour) >= daylight) break;
      int sunIndex = min(hour / 2, 4);
      float feltSun = mix(sun[sunIndex], sun[sunIndex + 1], float(hour - sunIndex * 2) / 2.0) / 3.0 - 30.0 + shift;
      float shadeHour = clamp(float(hour - 2) / 3.0, 0.0, 3.0);
      int shadeIndex = min(int(shadeHour), 2);
      float feltShade = mix(shade[shadeIndex], shade[shadeIndex + 1], shadeHour - float(shadeIndex)) / 3.0 - 30.0 + shift;
      warmth += min(cold(feltSun - u_thermal_taste.x), heat(feltShade + u_thermal_taste.y));
    }
    float at21 = shade[3] / 3.0 - 30.0 + shift;
    warmth = (warmth + ${EVENING_WORTH_IN_HOURS}.0 * min(eveningGrade(at21 - u_thermal_taste.z), heat(at21 + u_thermal_taste.y))) / (daylight + ${EVENING_WORTH_IN_HOURS}.0);
    float score = warmth * rain(pow(c.w / 50.0, 2.0) * u_weather_taste.y)
      * wind(d.x / 2.0 - u_weather_taste.x)
      * humidity(c.z / 3.0 - 30.0 - u_thermal_taste.w)
      * sunFactor(d.y / daylight);
    packedDays[day/4][day%4]=score;
  }

  days0=packedDays[0];days1=packedDays[1];days2=packedDays[2];days3=packedDays[3];
}`;

export const resolveFragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2DArray u_scores;
uniform highp usampler2DArray u_offsets;
uniform highp usampler2D u_cell_ordinals;
uniform int u_cell_rows;
uniform int u_month_count;
uniform int u_month_layers[15];
uniform int u_day_counts[15];
uniform float u_weights[15];
uniform bool u_single_day;
out vec4 result;
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  ivec2 cell = clamp(pixel / 4, ivec2(0), ivec2(359,179));
  int ordinal = int(texelFetch(u_cell_ordinals, cell, 0).r);
  float shares[7] = float[7](1.0,0.0,0.0,0.0,0.0,0.0,0.0);
  float thresholds[7] = float[7](${SCORE_THRESHOLDS.map(value => `${value}.0`).join(',')});
  float singleScore = 0.0;
  for (int month = 0; month < 15; month++) {
    if (month >= u_month_count) break;
    float offsetByte = float(texelFetch(u_offsets, ivec3(pixel, u_month_layers[month]), 0).r);
    if (offsetByte == 255.0) { result = vec4(255.0); return; }
    float level = clamp(((offsetByte - 128.0) / 10.0 - ${SHIFT_MINIMUM}.0) / ${SHIFT_STEP}.0, 0.0, ${SHIFT_LEVELS - 1}.0);
    int lower = min(int(level), ${SHIFT_LEVELS - 2});
    ivec2 address = ivec2(ordinal % ${CELL_TEXTURE_WIDTH}, ordinal / ${CELL_TEXTURE_WIDTH} + lower * u_cell_rows);
    for(int pack=0;pack<4;pack++) {
      if(pack*4>=u_day_counts[month]) break;
      vec4 a=texelFetch(u_scores,ivec3(address,month*4+pack),0);
      vec4 b=texelFetch(u_scores,ivec3(address+ivec2(0,u_cell_rows),month*4+pack),0);
      vec4 days=mix(a,b,level-float(lower));
      for(int day=0;day<4;day++) {
        if(pack*4+day>=u_day_counts[month]) break;
        float score=floor(days[day]*10000.0+0.5)/10000.0; singleScore=score;
        for(int threshold=1;threshold<7;threshold++) shares[threshold]+=step(thresholds[threshold],score)*u_weights[month]/float(u_day_counts[month]);
      }
    }
  }
  float typical=0.0;
  for(int threshold=5;threshold>=0;threshold--) {
    if(shares[threshold]<0.5-0.000001) continue;
    typical=threshold==5 ? 85.0+(shares[5]-0.5)*30.0 : mix(thresholds[threshold],thresholds[threshold+1],(shares[threshold]-0.5)/(shares[threshold]-shares[threshold+1]));
    typical=max(typical,thresholds[threshold]);
    break;
  }
  result=vec4(u_single_day ? singleScore : floor(typical*10000.0+0.5)/10000.0,shares[3],shares[5],max(0.0,1.0-shares[1]));
}`;

/** Resolves a 1° cell's reference score: uses the (2,2) centre pixel if land, else averages valid land pixels in the 4x4 block.
 *  Prevents coastal pixels from subtracting the sea sentinel (255) when the cell centre falls in water. */
const cellReferenceHelper = `
float cellReference(sampler2D grid, ivec2 blockOrigin, float scale, bool roundScores) {
  ivec2 centre = min(blockOrigin + ivec2(2), ivec2(1439, 720));
  float c = texelFetch(grid, centre, 0).r * scale;
  if (c <= 100.5) return roundScores ? floor(c) : c;
  float sum = 0.0;
  float count = 0.0;
  for (int dy = 0; dy < 4; dy++) {
    for (int dx = 0; dx < 4; dx++) {
      ivec2 q = min(blockOrigin + ivec2(dx, dy), ivec2(1439, 720));
      float s = texelFetch(grid, q, 0).r * scale;
      if (s <= 100.5) {
        sum += roundScores ? floor(s) : s;
        count += 1.0;
      }
    }
  }
  return count > 0.0 ? sum / count : -1.0;
}`;

/** Precomputes fine-grid (delta, landMask) into a GL_LINEAR-filterable RG16F texture once per grid change. */
export const prepFineFragment = `#version 300 es
precision highp float;
uniform highp sampler2D u_grid;
uniform float u_grid_scale;
uniform bool u_round_scores;
out vec2 outDelta;
${cellReferenceHelper}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float v = texelFetch(u_grid, p, 0).r * u_grid_scale;
  if (v > 100.5) { outDelta = vec2(0.0, 0.0); return; }
  if (u_round_scores) v = floor(v);
  float c = cellReference(u_grid, (p / 4) * 4, u_grid_scale, u_round_scores);
  outDelta = c >= 0.0 ? vec2(v - c, 1.0) : vec2(0.0, 1.0);
}`;

/** Precomputes coarse 360x181 cell-centre (score, landMask) into a GL_LINEAR-filterable RG16F texture once per grid change. */
export const prepCoarseFragment = `#version 300 es
precision highp float;
uniform highp sampler2D u_grid;
uniform float u_grid_scale;
uniform bool u_round_scores;
out vec2 outCoarse;
${cellReferenceHelper}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float c = cellReference(u_grid, p * 4, u_grid_scale, u_round_scores);
  outCoarse = c >= 0.0 ? vec2(c, 1.0) : vec2(0.0, 0.0);
}`;

/** Precomputes weighted 0.25° temperature offset & land mask (RG16F) on GPU once per period (0.2 ms, zero CPU pixel loop). */
export const prepOffsetFragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2DArray u_offsets;
uniform int u_month_count;
uniform int u_month_layers[15];
uniform float u_weights[15];
out vec2 outOffset;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (p.y > 600) { outOffset = vec2(0.0, 0.0); return; }
  float sum = 0.0;
  for (int m = 0; m < 15; m++) {
    if (m >= u_month_count) break;
    float b = float(texelFetch(u_offsets, ivec3(p, u_month_layers[m]), 0).r);
    if (b == 255.0) { outOffset = vec2(0.0, 0.0); return; }
    sum += ((b - 128.0) * 0.1) * u_weights[m];
  }
  outOffset = vec2(sum, 1.0);
}`;

export const mapVertex = `#version 300 es
uniform mat4 u_matrix;
uniform float u_world_offset;
in vec2 a_position;
out vec2 v_mercator;
void main() {
  v_mercator = vec2(a_position.x + u_world_offset, a_position.y);
  gl_Position = u_matrix * vec4(a_position.x + u_world_offset, a_position.y, 0.0, 1.0);
}`;

export const splineFunctions = `
vec4 cubicBSplineWeights(float t) {
  float u = 1.0 - t;
  return vec4(u*u*u, 3.0*t*t*t-6.0*t*t+4.0, -3.0*t*t*t+3.0*t*t+3.0*t+1.0, t*t*t) / 6.0;
}
/** Exact 4x4 cubic B-spline evaluated with 4 hardware GL_LINEAR texture fetches (Sigg & Hadwiger 2005). */
vec4 sampleBicubicLinear(sampler2D tex, vec2 coord, vec2 texSize) {
  vec2 base = floor(coord);
  vec2 f = coord - base;
  vec4 wx = cubicBSplineWeights(f.x);
  vec4 wy = cubicBSplineWeights(f.y);
  float g0x = wx.x + wx.y;
  float g1x = wx.z + wx.w;
  float g0y = wy.x + wy.y;
  float g1y = wy.z + wy.w;
  float u0 = (base.x - 0.5 + wx.y / g0x) / texSize.x;
  float u1 = (base.x + 1.5 + wx.w / g1x) / texSize.x;
  float v0 = (base.y - 0.5 + wy.y / g0y) / texSize.y;
  float v1 = (base.y + 1.5 + wy.w / g1y) / texSize.y;
  return g0y * (g0x * texture(tex, vec2(u0, v0)) + g1x * texture(tex, vec2(u1, v0)))
       + g1y * (g0x * texture(tex, vec2(u0, v1)) + g1x * texture(tex, vec2(u1, v1)));
}`;

/** Renders Nice Days score map with exact bicubic B-spline quality in 8 hardware texture fetches per pixel. */
export const mapFragment = `#version 300 es
precision highp float;
uniform highp sampler2D u_fine_delta;
uniform highp sampler2D u_coarse_grid;
uniform vec4 u_band_colours[6];
uniform vec4 u_land_colour;
uniform float u_edge_pixels;
uniform float u_overview_smoothing;
in vec2 v_mercator;
out vec4 fragColour;
${splineFunctions}
void main() {
  if (v_mercator.x < 0.0 || v_mercator.x > 1.0) discard;
  float latitude = degrees(atan(sinh(3.141592653589793 * (1.0 - 2.0 * v_mercator.y))));
  if (latitude < -60.0) discard;
  vec2 cell = vec2(v_mercator.x * 1440.0, (90.0 - latitude) * 4.0);
  vec2 fineDetail = sampleBicubicLinear(u_fine_delta, cell, vec2(1440.0, 721.0)).rg;
  if (fineDetail.y < 0.00001) discard;
  vec2 cellLattice = sampleBicubicLinear(u_coarse_grid, (cell - 2.0) * 0.25, vec2(360.0, 181.0)).rg;
  float score = cellLattice.x / max(cellLattice.y, 0.00001) + fineDetail.x / fineDetail.y * (1.0 - u_overview_smoothing);
  float edgeWidth = max(fwidth(score) * u_edge_pixels, 0.02);
  vec4 colour = u_band_colours[0];
  float contour = 0.0;
  float minimums[6] = float[6](${BANDS.map(band => `${band.minimum}.0`).join(',')});
  for (int band = 1; band < 6; band++) {
    float distanceToEdge = score - minimums[band];
    colour = mix(colour, u_band_colours[band], smoothstep(-edgeWidth, edgeWidth, distanceToEdge));
    contour = max(contour, 1.0 - smoothstep(0.0, edgeWidth * 2.0, abs(distanceToEdge)));
  }
  colour.rgb *= 1.0 - 0.14 * contour;
  vec3 landComposite = colour.rgb + u_land_colour.rgb * (1.0 - colour.a);
  fragColour = vec4(landComposite, 1.0);
}`;

/** Renders Limiting Factor and all 5 physical layers (Warmth, Walk home, Rain, Wind, Dew point)
 *  directly from bicubic-interpolated 1° physical fields + 0.25° temperature offsets on GPU:
 *  silky-smooth weather fronts at infinite zoom, zero 1° blocks, zero phantom rainbow stripes, instant layer & taste switching. */
export const physicalMapFragment = `#version 300 es
precision highp float;
uniform highp sampler2D u_fine_offset; // 1440x721 RG16F: (offsetC, landMask)
uniform highp sampler2D u_phys_a;      // 360x180 RGBA16F: (sun14, shade15, eve21, landMask)
uniform highp sampler2D u_phys_b;      // 360x180 RGBA16F: (rain, wind, dew, landMask)
uniform highp sampler2D u_phys_c;      // 360x180 RGBA16F: mean daily (rainFactor*100, windFactor*100, humidityFactor*100, landMask)
uniform highp sampler2D u_fine_delta;  // 1440x721 RG16F: exact Nice Days fine delta
uniform highp sampler2D u_coarse_grid; // 360x181 RG16F: exact Nice Days coarse score
uniform float u_overview_smoothing;
uniform bool u_has_score_field;
uniform vec4 u_thermal_taste;          // (warmShift, heatShift, eveningShift, humidityShift)
uniform vec2 u_weather_taste;          // (windShift, rainScale)
uniform int u_layer_mode;              // 1=why-not, 2=warmth, 3=evening, 4=rain, 5=wind, 6=humidity
uniform vec4 u_band_colours[6];
uniform vec4 u_land_colour;
uniform float u_edge_pixels;
in vec2 v_mercator;
out vec4 fragColour;
${splineFunctions}
${curveFunction('cold', COLD_GRADE_BY_FEELS_IN_SUN)}
${curveFunction('heat', HEAT_GRADE_BY_FEELS_IN_SHADE)}
${curveFunction('eveningGrade', EVENING_GRADE_BY_FEELS_AT_21)}
${curveFunction('rainCurve', RAIN_FACTOR_BY_MM)}
${curveFunction('windCurve', WIND_FACTOR_BY_KMH)}
${curveFunction('humidityCurve', HUMIDITY_FACTOR_BY_DEW_POINT)}

void main() {
  if (v_mercator.x < 0.0 || v_mercator.x > 1.0) discard;
  float latitude = degrees(atan(sinh(3.141592653589793 * (1.0 - 2.0 * v_mercator.y))));
  if (latitude < -60.0) discard;
  vec2 cell = vec2(v_mercator.x * 1440.0, (90.0 - latitude) * 4.0);
  vec2 fineOff = sampleBicubicLinear(u_fine_offset, cell, vec2(1440.0, 721.0)).rg;
  if (fineOff.y < 0.00001) discard;
  float off = fineOff.x / fineOff.y;
  vec2 coarseCoord = (cell - 2.0) * 0.25;

  if (u_layer_mode == 1) {
    // Limiting factor: align the Nice/Not-Nice contour directly with the exact Nice Days score field,
    // and use true day-by-day factor averages for Rain, Wind, and Humidity so single stormy days aren't washed out by means.
    vec4 pa = sampleBicubicLinear(u_phys_a, coarseCoord, vec2(360.0, 180.0));
    vec4 pc = sampleBicubicLinear(u_phys_c, coarseCoord, vec2(360.0, 180.0));
    float ma = max(pa.a, 0.00001);
    float mc = max(pc.a, 0.00001);
    float s14 = pa.r / ma + off;
    float sh15 = pa.g / ma + off;
    float e21 = pa.b / ma + off;

    float cScore = min(cold(s14 - u_thermal_taste.x), eveningGrade(e21 - u_thermal_taste.z));
    float hScore = heat(sh15 + u_thermal_taste.y);
    float rScore = clamp(pc.r / mc, 0.0, 100.0);
    float wScore = clamp(pc.g / mc, 0.0, 100.0);
    float mScore = clamp(pc.b / mc, 0.0, 100.0);

    float combined = min(cScore, hScore) * (rScore * 0.01) * (wScore * 0.01) * (mScore * 0.01);
    if (u_has_score_field) {
      vec2 fineDetail = sampleBicubicLinear(u_fine_delta, cell, vec2(1440.0, 721.0)).rg;
      if (fineDetail.y >= 0.00001) {
        vec2 cellLattice = sampleBicubicLinear(u_coarse_grid, coarseCoord, vec2(360.0, 181.0)).rg;
        combined = cellLattice.x / max(cellLattice.y, 0.00001) + fineDetail.x / fineDetail.y * (1.0 - u_overview_smoothing);
      }
    }

    float scores[6];
    scores[0] = cScore; // Cold
    scores[1] = hScore; // Hot
    scores[2] = rScore; // Rain
    scores[3] = wScore; // Wind
    scores[4] = mScore; // Muggy
    // Nice wins if and only if the exact Nice Days score >= 55, with smooth margin at the 55 contour
    int worst = 0;
    int secondWorst = 1;
    if (scores[1] < scores[0]) { worst = 1; secondWorst = 0; }
    for (int i = 2; i < 5; i++) {
      if (scores[i] < scores[worst]) { secondWorst = worst; worst = i; }
      else if (scores[i] < scores[secondWorst]) { secondWorst = i; }
    }
    int best;
    int second;
    float margin;
    if (combined >= 55.0) {
      best = 5;
      second = worst;
      margin = combined - 55.0;
    } else {
      best = worst;
      float marginToNice = 55.0 - combined;
      float marginToOther = scores[secondWorst] - scores[worst];
      if (marginToNice < marginToOther) {
        second = 5;
        margin = marginToNice;
      } else {
        second = secondWorst;
        margin = marginToOther;
      }
    }
    float edgeWidth = max(fwidth(margin) * u_edge_pixels, 0.15);
    float blend = smoothstep(0.0, edgeWidth, margin);
    vec4 colour = mix(u_band_colours[second], u_band_colours[best], 0.5 + 0.5 * blend);
    float contour = 1.0 - smoothstep(0.0, edgeWidth * 1.6, margin);
    colour.rgb *= 1.0 - 0.14 * contour;
    vec3 landComposite = colour.rgb + u_land_colour.rgb * (1.0 - colour.a);
    fragColour = vec4(landComposite, 1.0);
    return;
  }

  // Physical scalar layers (2=warmth, 3=evening, 4=rain, 5=wind, 6=humidity)
  float value = 0.0;
  float cuts[5];
  if (u_layer_mode == 2 || u_layer_mode == 3) {
    vec4 pa = sampleBicubicLinear(u_phys_a, coarseCoord, vec2(360.0, 180.0));
    float ma = max(pa.a, 0.00001);
    if (u_layer_mode == 2) {
      value = pa.r / ma + off;
      cuts = float[5](8.0, 14.0, 18.0, 23.0, 28.0);
    } else {
      value = pa.b / ma + off;
      cuts = float[5](6.0, 11.0, 15.0, 19.0, 24.0);
    }
  } else {
    vec4 pb = sampleBicubicLinear(u_phys_b, coarseCoord, vec2(360.0, 180.0));
    float mb = max(pb.a, 0.00001);
    if (u_layer_mode == 4) {
      value = max(0.0, pb.r / mb);
      cuts = float[5](0.2, 0.5, 1.5, 3.0, 6.0);
    } else if (u_layer_mode == 5) {
      value = max(0.0, pb.g / mb);
      cuts = float[5](8.0, 14.0, 20.0, 26.0, 34.0);
    } else {
      value = pb.b / mb;
      cuts = float[5](8.0, 13.0, 17.0, 20.0, 23.0);
    }
  }

  float edgeWidth = max(fwidth(value) * u_edge_pixels, 0.02);
  vec4 colour = u_band_colours[0];
  float contour = 0.0;
  for (int i = 0; i < 5; i++) {
    float dist = value - cuts[i];
    colour = mix(colour, u_band_colours[i + 1], smoothstep(-edgeWidth, edgeWidth, dist));
    contour = max(contour, 1.0 - smoothstep(0.0, edgeWidth * 2.0, abs(dist)));
  }
  colour.rgb *= 1.0 - 0.14 * contour;
  vec3 landComposite = colour.rgb + u_land_colour.rgb * (1.0 - colour.a);
  fragColour = vec4(landComposite, 1.0);
}`;

/** Exact loaded 30 arc-second cells replace the overview at their real geographic area. */
export const finePixelVertex = `#version 300 es
uniform mat4 u_matrix;
uniform float u_world_offset;
in vec2 a_position;
in float a_score;
out float v_score;
out float v_world_x;
void main() {
  v_score = a_score;
  v_world_x = a_position.x + u_world_offset;
  gl_Position = u_matrix * vec4(a_position.x + u_world_offset, a_position.y, 0.0, 1.0);
}`;

export const finePixelFragment = `#version 300 es
precision highp float;
uniform vec4 u_band_colours[6];
uniform vec4 u_land_colour;
in float v_score;
in float v_world_x;
out vec4 fragColour;
void main() {
  if (v_world_x < 0.0 || v_world_x > 1.0) discard;
  vec4 colour = u_band_colours[0];
  float minimums[6] = float[6](${BANDS.map(band => `${band.minimum}.0`).join(',')});
  for (int band = 1; band < 6; band++) if (v_score >= minimums[band]) colour = u_band_colours[band];
  fragColour = vec4(colour.rgb + u_land_colour.rgb * (1.0 - colour.a), 1.0);
}`;
