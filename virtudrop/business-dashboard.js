import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { calculateOrderMoney, financialRequestFields, moneyLabel, validateManualAddress, validatePickupLocation } from './vd-order-money.js?v=20260624-split-cod-1';

const SUPABASE_URL = 'https://vgmzzavxhuarlacnvnoz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_riDvZH96FeYGnF0bLYQErg_tlRv71CX';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
window.supabase = supabase;

// Remember answers for the same link / coordinates, so re-running the delivery
// estimate (payment type changed, form re-checked...) does not ask Google again.
const resolvedLocationCache = new Map();

async function resolveGoogleLocation(payload) {
  const cacheKey = JSON.stringify(payload);
  if (resolvedLocationCache.has(cacheKey)) {
    return { ...resolvedLocationCache.get(cacheKey) };
  }

  const response = await fetch(
    SUPABASE_URL + '/functions/v1/resolve-google-location',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY
      },
      body: JSON.stringify(payload)
    }
  );

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const error = new Error(
      data?.message ||
      'Google location lookup returned HTTP ' + response.status + '.'
    );
    error.status = response.status;
    console.error('[VirtuDrop Google Location] Edge Function error:', error);
    throw error;
  }

  if (!data?.success) {
    return null;
  }

  resolvedLocationCache.set(cacheKey, data);
  return { ...data };
}

// ── Config ────────────────────────────────────────────────────────
const REMOTE_ZONE_CODE = 'REMOTE';
const COVERED_ZONE_CODES = new Set(['A', 'B', 'C', 'D']);
const STANDARD_FEES = { standard: 40, extended: 50 };
const DELIVERY_DISCLAIMER = 'Delivery rates are based on general service areas. Exact pricing may vary for locations significantly outside the normal route or with difficult access. We are happy to confirm the applicable fee before delivery.';
const REMOTE_DELIVERY_MESSAGE = 'Remote Area - Delivery from TT$60. Final fee to be confirmed.';
const EXTENDED_AREA_NAMES = new Set([
  'wallerfield', 'cumuto', 'guanapo', 'heights of guanapo', 'lopinot', 'surrey village',
  'arena', 'gran couva', 'todds road', 'todds road station', 'las lomas', 'esmeralda',
  'madras', 'st helena', 'st helena eastern sections', 'orange grove',
  'point fortin', 'oropouche', 'san francique', 'la brea', 'aripero', 'rousillac',
  'carenage', 'chaguaramas', 'chaguaramus', 'paramin'
]);
const YD_HARVEST_IDENTIFIERS = new Set([
  'ydharvest',
  'ydharvestltd',
  'ydharvestlimited'
]);
// YD Harvest no longer has its own negotiated delivery rate -- it now uses
// the same standard/extended zone pricing as every other business client,
// so the hardcoded YD Harvest rate table and identity-based override that
// used to live here have been removed. Business-specific overrides now come
// only from active rows in business_delivery_rates (see loadBusinessDeliveryRates).
// isYdHarvestIdentity/YD_HARVEST_IDENTIFIERS are still used below to gate the
// driver-tab switch for YD Harvest's owner fill-in coverage -- unrelated to
// pricing, so that stays as-is.

let bizEstimateTimer = null;
let latestBizEstimate = null;
let zonesPromise = null;
const businessRatesPromises = new Map();

function withTimeout(promise, ms, fallback) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]);
}

function hasUsableCoordinate(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function normaliseZoneText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\bsaint\b/g, 'st')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normaliseIdentifier(value) {
  return normaliseZoneText(value).replace(/\s+/g, '');
}

function isYdHarvestIdentity(identity = {}) {
  return [
    identity.business_name,
    identity.businessName,
    identity.slug,
    identity.businessSlug
  ].some(value => YD_HARVEST_IDENTIFIERS.has(normaliseIdentifier(value)));
}

function zoneAreaVariants(area) {
  const raw = String(area || '');
  const withoutParen = raw.replace(/\([^)]*\)/g, ' ');
  const withoutQualifier = withoutParen.replace(/\b(proper|north side|south side)\b/gi, ' ');
  return [...new Set([
    raw,
    withoutParen,
    withoutQualifier,
    ...raw.split('/'),
    ...withoutParen.split('/'),
    ...withoutQualifier.split('/')
  ].map(normaliseZoneText).filter(value => value.length >= 3))];
}

function zoneAreaAliasNames(area = {}) {
  return (area.zone_area_aliases || area.aliases || [])
    .flatMap(alias => [alias.match_value || alias.alias_name, alias.street_hint])
    .filter(Boolean);
}

function areaSearchVariants(area) {
  return [
    ...zoneAreaVariants(typeof area === 'string' ? area : area?.area_name),
    ...zoneAreaAliasNames(area).flatMap(value => zoneAreaVariants(value))
  ];
}

function textMatchesAnyAreaVariant(input, variants) {
  const text = normaliseZoneText(input);
  if (!text) return false;
  return variants.some(target => scoreVariantMatch(text, target, 200) > 0);
}

function normalizedTokens(value) {
  return normaliseZoneText(value).split(' ').filter(Boolean);
}

function phraseInText(text, value) {
  const textTokens = normalizedTokens(text);
  const targetTokens = normalizedTokens(value);
  if (!textTokens.length || !targetTokens.length || targetTokens.length > textTokens.length) return false;

  for (let index = 0; index <= textTokens.length - targetTokens.length; index += 1) {
    if (targetTokens.every((token, offset) => textTokens[index + offset] === token)) return true;
  }

  return false;
}

function scoreVariantMatch(text, value, baseScore) {
  const target = normaliseZoneText(value);
  if (!text || !target) return 0;
  if (text === target) return baseScore + 80;
  if (phraseInText(text, target)) return baseScore + Math.min(target.length, 40);

  const targetTokens = target.split(' ').filter(token => token.length > 2);
  if (targetTokens.length > 1 && targetTokens.every(token => phraseInText(text, token))) {
    return baseScore - 25 + targetTokens.length;
  }

  return 0;
}

function scoreAreaMatch(input, area = {}) {
  const text = normaliseZoneText(input);
  if (!text) return { score: 0, matchedAlias: null };

  let bestScore = 0;
  let matchedAlias = null;

  for (const variant of zoneAreaVariants(area.area_name || area)) {
    bestScore = Math.max(bestScore, scoreVariantMatch(text, variant, 300));
  }

  for (const alias of area.zone_area_aliases || area.aliases || []) {
    const aliasValue = alias.match_value || alias.alias_name;
    for (const variant of zoneAreaVariants(aliasValue)) {
      const score = scoreVariantMatch(text, variant, 240);
      if (score > bestScore) {
        bestScore = score;
        matchedAlias = alias;
      }
    }

    if (alias.street_hint) {
      for (const variant of zoneAreaVariants(alias.street_hint)) {
        const score = scoreVariantMatch(text, variant, 120);
        if (score > bestScore) {
          bestScore = score;
          matchedAlias = alias;
        }
      }
    }
  }

  return { score: bestScore, matchedAlias };
}

function areaMatches(input, area) {
  return scoreAreaMatch(input, area).score > 0;
}

function matchedZoneAreaAlias(input, area = {}) {
  return scoreAreaMatch(input, area).matchedAlias;
}

async function loadEstimateZones() {
  if (!zonesPromise) {
    zonesPromise = (async () => {
      let result = await supabase
        .from('zones')
        .select('id, code, name, region, active, zone_areas(id, area_name, rate_band, zone_area_aliases(alias_name, match_value, street_hint, active))')
        .eq('active', true)
        .order('code');
      if (result.error) {
        result = await supabase
          .from('zones')
          .select('id, code, name, region, active, zone_areas(area_name)')
          .eq('active', true)
          .order('code');
      }
      if (result.error) throw result.error;
      return result.data || [];
    })();
  }
  return zonesPromise;
}

async function loadBusinessDeliveryRates(businessClientId) {
  if (!businessClientId) return [];
  if (!businessRatesPromises.has(businessClientId)) {
    businessRatesPromises.set(businessClientId, (async () => {
      const result = await supabase
        .from("business_delivery_rates")
        .select("match_type, match_value, delivery_fee, rate_note")
        .eq("business_client_id", businessClientId)
        .eq("active", true)
        .order("match_type");

      if (result.error) {
        console.warn("Business delivery rates could not be loaded:", result.error);
        return [];
      }

      return result.data || [];
    })());
  }
  return businessRatesPromises.get(businessClientId);
}

function extractLatLngFromMapsUrl(url) {
  try {
    const decoded = decodeURIComponent(String(url || ''));
    const patterns = [
      /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
      /[?&](?:q|query|ll)=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
      /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
      /(-?\d+\.\d+),\s*(-?\d+\.\d+)/
    ];
    for (const pattern of patterns) {
      const match = decoded.match(pattern);
      if (match) return { lat: Number(match[1]), lng: Number(match[2]) };
    }
  } catch {}
  return null;
}

function extractTextFromMapsUrl(url) {
  try {
    const parsed = new URL(String(url || ''), window.location.origin);
    const query = parsed.searchParams.get('q') || parsed.searchParams.get('query');
    if (query && !/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(query)) {
      return query.replace(/\+/g, ' ');
    }
    const placeMatch = parsed.pathname.match(/\/(?:place|search)\/([^/@]+)/i);
    if (placeMatch) return decodeURIComponent(placeMatch[1]).replace(/\+/g, ' ');
  } catch {}
  return '';
}

function collectOsmText(data) {
  if (!data) return '';
  const address = data.address || {};
  return [
    data.display_name,
    data.name,
    address.road,
    address.neighbourhood,
    address.suburb,
    address.village,
    address.town,
    address.city,
    address.county,
    address.state,
    address.postcode,
    address.country
  ].filter(Boolean).join(' ');
}

async function reverseGeocodeWithOpenStreetMap(lat, lng) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&addressdetails=1`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return '';
    return collectOsmText(await res.json());
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

async function geocodeAddressWithOpenStreetMap(address) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&countrycodes=tt&q=${encodeURIComponent(address)}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return '';
    const data = await res.json();
    return collectOsmText(Array.isArray(data) ? data[0] : data);
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

async function reverseGeocode(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  return reverseGeocodeWithOpenStreetMap(lat, lng);
}

async function geocodeAddress(address) {
  if (!address) return '';
  const osmText = await geocodeAddressWithOpenStreetMap(address);
  return [address, osmText].filter(Boolean).join(' ');
}

function matchZoneFromText(zones, text) {
  let bestMatch = null;
  for (const zone of zones) {
    const areas = zone.zone_areas || [];
    for (const area of areas) {
      const { score, matchedAlias } = scoreAreaMatch(text, area);
      if (score > (bestMatch?.score || 0)) {
        bestMatch = { zone, matchedArea: area, matchedAlias, score };
      }
    }
  }
  return bestMatch;
}

/*
 * The resolver names the zone and the service-area it matched. Turn that back
 * into the same match shape the text matcher returns, so fees still come from
 * the matched area's rate band. Null when the resolver found nothing on the
 * list (the text matcher then takes over).
 */
function matchFromResolvedAddress(zones, resolved) {
  if (!resolved?.areaInServiceList || !resolved.zoneCode || !resolved.areaName) return null;

  const zone = zones.find(item => String(item.code || '').toUpperCase() === String(resolved.zoneCode).toUpperCase());
  if (!zone) return null;

  let best = null;
  for (const area of zone.zone_areas || []) {
    const { score, matchedAlias } = scoreAreaMatch(resolved.areaName, area);
    if (score > (best?.score || 0)) best = { zone, matchedArea: area, matchedAlias, score };
  }

  return best;
}

function classifyZoneMatch(match) {
  if (!match?.zone) {
    return {
      status: 'unknown',
      fee: null,
      zoneCode: '',
      zoneName: '',
      region: '',
      matchedArea: '',
      feeLabel: '',
      message: 'Manual confirmation required. We could not match this location to a listed delivery area.'
    };
  }

  const code = String(match.zone.code || '').toUpperCase();
  const matchedAreaName = match.matchedArea?.area_name || '';
  const rateBand = match.matchedArea?.rate_band || (EXTENDED_AREA_NAMES.has(normaliseZoneText(matchedAreaName)) ? 'extended' : 'standard');
  if (code === REMOTE_ZONE_CODE || rateBand === 'remote' || !COVERED_ZONE_CODES.has(code)) {
    return {
      status: 'remote',
      fee: null,
      zoneCode: code,
      zoneName: match.zone.name || 'Remote / Special Route',
      region: match.zone.region || 'Manual Review',
      matchedArea: matchedAreaName,
      feeLabel: 'From $60 TTD',
      message: REMOTE_DELIVERY_MESSAGE
    };
  }

  return {
    status: rateBand === 'extended' ? 'extended' : 'standard',
    fee: STANDARD_FEES[rateBand] || STANDARD_FEES.standard,
    zoneCode: code,
    zoneName: match.zone.name || `Zone ${code}`,
    region: match.zone.region || 'Listed Zone',
    matchedArea: matchedAreaName,
    rateBand,
    feeLabel: `$${Number(STANDARD_FEES[rateBand] || STANDARD_FEES.standard).toFixed(2)} TTD`,
    message: rateBand === 'extended' ? 'Extended delivery area' : (match.zone.region || 'Standard delivery area'),
    disclaimer: DELIVERY_DISCLAIMER
  };
}

function applyBusinessRate(estimate, rates, sourceText) {
  if (!estimate || !Array.isArray(rates) || !rates.length) {
    return estimate;
  }

  const areaRate = rates.find(rate =>
    rate.match_type === "area" &&
    (
      areaMatches(sourceText, rate.match_value) ||
      areaMatches(estimate.matchedArea, rate.match_value)
    )
  );
  const bandRate = rates.find(rate =>
    estimate.fee !== null &&
    rate.match_type === "rate_band" &&
    normaliseZoneText(rate.match_value) === normaliseZoneText(estimate.status)
  );
  const rate = areaRate || bandRate;

  if (!rate) return estimate;

  return {
    ...estimate,
    fee: Number(rate.delivery_fee),
    rateBand: "override",
    businessRateApplied: true,
    businessRateMatch: rate.match_value,
    businessRateNote: rate.rate_note || "",
    status: areaRate && estimate.fee === null ? 'business_area' : estimate.status,
    zoneCode: areaRate && estimate.fee === null ? '' : estimate.zoneCode,
    zoneName: areaRate && estimate.fee === null ? '' : estimate.zoneName,
    region: areaRate && estimate.fee === null ? '' : estimate.region,
    message: rate.rate_note || estimate.message
  };
}

// YD Harvest sets its own delivery price on every order (VirtuDrop picks the zone later,
// in Zone Confirmation). When a price is filled in, the estimate is exactly that price, so
// the estimate box, the order summary and the submitted order all agree. Everyone else keeps
// the normal automatic estimate.
function ydDeliveryPrice() {
  if (!isYdHarvestIdentity(business)) return null;
  const raw = el('#ydDeliveryPrice')?.value;
  const price = Number(raw);
  if (raw === '' || raw === undefined || !Number.isFinite(price) || price < 0) return null;
  return Math.round(price * 100) / 100;
}

async function estimateDeliveryZone(input) {
  const price = ydDeliveryPrice();
  if (price !== null) {
    return {
      status: 'standard',
      fee: price,
      zoneCode: '',
      zoneName: '',
      region: '',
      matchedArea: '',
      rateBand: 'override',
      feeLabel: `$${price.toFixed(2)} TTD`,
      message: 'Delivery price set by you. VirtuDrop confirms the zone.',
      label: 'Set by you',
      debug: { source: 'client_preset', hasCoordinates: true, addressFound: true, zonesLoaded: true }
    };
  }
  return estimateDeliveryZoneBase(input);
}

window.ydPriceZoneChanged = function() {
  try { window.updateBizEstimate?.(); } catch (_) { /* estimate refresh is optional */ }
};

function setupYdPriceZone() {
  const block = el('#ydPriceZoneBlock');
  if (block) block.style.display = isYdHarvestIdentity(business) ? '' : 'none';
}
async function estimateDeliveryZoneBase({
  businessClientId = null,
  houseNumber = '',
  streetName = '',
  areaName = '',
  mapsLink = '',
  latitude = null,
  longitude = null,
  businessName = '',
  businessSlug = ''
}) {
  const debug = {
    hasCoordinates: hasUsableCoordinate(latitude) && hasUsableCoordinate(longitude),
    hasMapsLink: Boolean(mapsLink),
    source: '',
    addressFound: false,
    zonesLoaded: false,
    locationError: ''
  };
  const hasCoordinateInput = hasUsableCoordinate(latitude) && hasUsableCoordinate(longitude);
  const hasMapsInput = Boolean(mapsLink);
  const hasManualInput = Boolean(streetName || areaName);
  const shouldUseManualAddress = hasManualInput || (!hasCoordinateInput && !hasMapsInput);
  const manualText = shouldUseManualAddress
    ? [houseNumber, streetName, areaName].filter(Boolean).join(' ')
    : '';
  if (shouldUseManualAddress && (streetName || areaName)) {
    const addressError = validateManualAddress(streetName, areaName);
    if (addressError) {
      debug.locationError = addressError;
    }
  }
  let sourceText = '';
  let sourceLabel = shouldUseManualAddress ? (areaName || streetName || '') : '';
  let resolvedAddress = null;

    if (manualText) {
      debug.source = 'manual';
      sourceText = manualText;
      sourceLabel = areaName || streetName || manualText;
    }

    if (
      !sourceText &&
      hasUsableCoordinate(latitude) &&
      hasUsableCoordinate(longitude)
    ) {
      debug.source = 'gps';

      try {
        resolvedAddress = await withTimeout(
          resolveGoogleLocation({
            latitude: Number(latitude),
            longitude: Number(longitude)
          }),
          15000,
          null
        );
      } catch (error) {
        console.warn(
          '[VirtuDrop Google Location] GPS resolution failed:',
          error
        );
        debug.locationError =
          error?.message ||
          'Google GPS resolution failed.';
      }

      if (resolvedAddress) {
        debug.hasCoordinates = true;

        sourceText =
          resolvedAddress.searchText ||
          resolvedAddress.formattedAddress ||
          '';

        sourceLabel =
          resolvedAddress.areaName ||
          resolvedAddress.formattedAddress ||
          '';
      } else {
        sourceText = await withTimeout(
          reverseGeocode(
            Number(latitude),
            Number(longitude)
          ),
          10000,
          ''
        ) || '';

        sourceLabel = sourceText;
      }
    }

    if (!sourceText && mapsLink) {
      debug.source = 'maps-link';

      try {
        resolvedAddress = await withTimeout(
          resolveGoogleLocation({
            mapsLink
          }),
          15000,
          null
        );
      } catch (error) {
        console.warn(
          '[VirtuDrop Google Location] Maps-link resolution failed:',
          error
        );
        debug.locationError =
          error?.message ||
          'Google Maps link resolution failed.';
      }

      if (resolvedAddress) {
        debug.hasCoordinates = true;

        sourceText =
          resolvedAddress.searchText ||
          resolvedAddress.formattedAddress ||
          '';

        sourceLabel =
          resolvedAddress.areaName ||
          resolvedAddress.formattedAddress ||
          '';
      } else {
        const coords = extractLatLngFromMapsUrl(mapsLink);
        const readableMapsText = coords ? '' : extractTextFromMapsUrl(mapsLink);

        if (coords) {
          debug.hasCoordinates = true;

          sourceText = await withTimeout(
            reverseGeocode(coords.lat, coords.lng),
            10000,
            ''
          ) || '';

          sourceLabel = sourceText;
        } else if (readableMapsText) {
          sourceText = [
            readableMapsText,
            await withTimeout(
              geocodeAddress(readableMapsText),
              10000,
              ''
            )
          ].filter(Boolean).join(' ');
          sourceLabel = readableMapsText;
        }
      }
    }

    debug.addressFound = Boolean(sourceText);

    if (!sourceText) {
      const coordinatesMessage = debug.hasCoordinates
        ? 'Coordinates were captured, but address lookup failed. Enter the street and area manually so we can calculate the delivery fee.'
        : 'The Google Maps location could not be identified. Check the link or enter the address manually.';

      return {
        status: 'unknown',
        fee: null,
        zoneCode: '',
        zoneName: '',
        region: '',
        matchedArea: '',
        sourceText: '',
        resolvedAddress: null,
        label: 'Location could not be identified',
        debug,
        message: coordinatesMessage
      };
    }

    const zones = await withTimeout(
      loadEstimateZones(),
      7000,
      null
    );

    if (!zones) {
      return {
        status: 'unknown',
        fee: null,
        zoneCode: '',
        zoneName: '',
        region: '',
        matchedArea: '',
        sourceText,
        resolvedAddress,
        label: sourceLabel || sourceText,
        debug,
        message:
          'Address found, but zone data could not be loaded. Try again.'
      };
    }

    debug.zonesLoaded = true;

    /*
     * The resolver already matched Google's place names against the
     * service-area list and named the zone. Trust that over a free-text
     * scan of everything Google returned, which can pick the wrong place.
     */
    const match =
      matchFromResolvedAddress(zones, resolvedAddress) ||
      matchZoneFromText(
        zones,
        sourceText
      );

    /*
     * Only fill a missing area. Never replace Google's area with the
     * zone-table entry (it can be a long description such as "Arima up to
     * approximately Tumpuna Road"), and never invent a street from an alias.
     */
    if (
      resolvedAddress &&
      !resolvedAddress.areaName &&
      match?.matchedArea?.area_name
    ) {
      resolvedAddress.areaName =
        match.matchedArea.area_name;
    }

    const estimate = {
      ...classifyZoneMatch(match),
      sourceText,
      resolvedAddress,
      debug,
      label:
        match?.matchedArea?.area_name ||
        sourceLabel ||
        sourceText
    };

    const businessRates = await withTimeout(
      loadBusinessDeliveryRates(businessClientId),
      5000,
      []
    );

    return applyBusinessRate(estimate, businessRates, sourceText);
}

function formatEstimateRows({ estimate, paymentType, packageValue }) {
  const rows = [];
  const settlement = el('#clientFeeSettlement')?.value || null;
  const pickupRequired = Boolean(el('#pickupRequired')?.checked);
  const pickupParcelCount = Number(el('#pickupParcelCount')?.value || 1);
  const pickupFeeSettlement = el('#pickupFeeSettlement')?.value || null;
  const labelPrintRequested = Boolean(el('#printLabelRequested')?.checked);
  const money = calculateOrderMoney({
    paymentOption: paymentType,
    packageValue,
    deliveryFee: estimate.fee,
    clientFeeSettlement: settlement,
    pickupRequired,
    pickupParcelCount,
    pickupFeeSettlement,
    labelPrintRequested
  });

  if (estimate.status === 'unknown') {
    rows.push(['Delivery Fee', 'Manual confirmation required']);
  } else if (estimate.status === 'remote') {
    rows.push(['Delivery Fee', estimate.feeLabel || (estimate.fee !== null ? `$${Number(estimate.fee).toFixed(2)} TTD` : 'From $60 TTD')]);
  } else {
    rows.push(['Delivery Fee', estimate.feeLabel || `$${Number(estimate.fee).toFixed(2)} TTD`]);
  }
  rows.push(["Zone", estimate.zoneCode ? estimate.zoneName + " - " + estimate.region : estimate.message]);
  if (estimate.status === 'remote') {
    rows.push(['Confirmation', estimate.message]);
  } else if (estimate.disclaimer) {
    rows.push(['Note', estimate.disclaimer]);
  }
  if (estimate.businessRateApplied) {
    rows.push(["Business Rate", estimate.businessRateNote || "Matched " + estimate.businessRateMatch]);
  }
  if (estimate.status === 'unknown' && estimate.debug) {
    rows.push(['Location Source', estimate.debug.source || 'none']);
    rows.push(['Coordinates', estimate.debug.hasCoordinates ? 'Captured' : 'Not available']);
    rows.push(['Address Lookup', estimate.debug.addressFound ? 'Found address text' : 'No address returned']);
    if (estimate.debug.locationError) {
      rows.push(['Lookup Error', estimate.debug.locationError]);
    }
    rows.push(['Zone Data', estimate.debug.zonesLoaded ? 'Loaded' : 'Not loaded']);
  }

  if ((paymentType === 'cod' || paymentType === 'cod-client-delivery') && money.packageValue > 0) {
    rows.push(['Package Value', moneyLabel(money.packageValue)]);
    rows.push(['Customer Pays', moneyLabel(money.customerAmountDue)]);
    rows.push(['Driver Collects', moneyLabel(money.driverAmountToCollect)]);
    if (paymentType === 'cod-client-delivery') {
      rows.push(['Business Owes VirtuDrop', moneyLabel(estimate.fee)]);
      rows.push(['Settlement', settlement === 'deduct_from_remittance' ? 'Deduct from remittance' : 'Pay separately']);
    }
  } else if (paymentType === 'pkg-online') {
    rows.push(['Customer Pays', moneyLabel(money.customerAmountDue)]);
    rows.push(['Driver Collects', moneyLabel(money.driverAmountToCollect)]);
  } else if (paymentType === 'all-online') {
    rows.push(['Customer Pays Driver', '$0.00']);
    rows.push(['Business Owes VirtuDrop', moneyLabel(estimate.fee)]);
    rows.push(['Settlement', settlement === 'deduct_from_remittance' ? 'Deduct from remittance' : 'Pay separately']);
  }
  if (pickupRequired) {
    rows.push([money.pickupFee > 0 ? 'Pickup Fee (1-4 items)' : 'Pickup Fee (5+ items)', money.pickupFee > 0 ? moneyLabel(money.pickupFee) : 'Free']);
    if (money.pickupFee > 0) rows.push(['Pickup Settlement', pickupFeeSettlement === 'deduct_from_remittance' ? 'Deduct from remittance' : 'Pay separately']);
  }
  if (labelPrintRequested) {
    rows.push(['Label Printing Fee', moneyLabel(money.labelPrintFee)]);
  }

  return rows;
}

function currentEstimateInput() {
  const gpsResult = el('#gpsResult');
  const hasGps = gpsResult?.dataset.lat && gpsResult?.dataset.lng;
  const mapsLink = el('#mapsLink')?.value.trim() || '';
  const houseNumber = el('#houseNum')?.value.trim() || '';
  const streetName = el('#streetName')?.value.trim() || '';
  const areaName = el('#areaName')?.value.trim() || '';
  // Street/area the form filled in from a map link are NOT "typed by the
  // client". Counting them as typed made every later estimate ignore the link
  // and re-use whatever (possibly wrong) text had been filled in.
  const typedAddress = Boolean(userEnteredValue(el('#streetName')) || userEnteredValue(el('#areaName')));
  const useManualAddress = manualLocationMode || activeLocTab === 'manual' || typedAddress;
  const useMapsLink = !useManualAddress && Boolean(mapsLink);
  return {
    supabase,
    businessClientId: business?.id || null,
    businessName: business?.business_name || '',
    businessSlug: business?.slug || '',
    houseNumber: useManualAddress ? houseNumber : '',
    streetName: useManualAddress ? streetName : '',
    areaName: useManualAddress ? areaName : '',
    mapsLink: useMapsLink ? mapsLink : '',
    latitude: !useManualAddress && !useMapsLink && hasGps ? Number(gpsResult.dataset.lat) : null,
    longitude: !useManualAddress && !useMapsLink && hasGps ? Number(gpsResult.dataset.lng) : null
  };
}

function hasEstimateLocation(input) {
  const hasManualAddress = Boolean(input.streetName && input.areaName);
  return Boolean(hasManualAddress || input.mapsLink ||
    (Number.isFinite(input.latitude) && Number.isFinite(input.longitude)));
}

function clearSharedLocationForManualEdit() {
  manualLocationMode = true;
  const gpsResult = el('#gpsResult');
  if (gpsResult) {
    delete gpsResult.dataset.lat;
    delete gpsResult.dataset.lng;
    delete gpsResult.dataset.resolvedMapsLink;
    gpsResult.textContent = '';
    gpsResult.style.display = 'none';
  }
  const mapsInput = el('#mapsLink');
  if (mapsInput) mapsInput.value = '';
  latestBizEstimate = null;
}

function renderEstimateBreakdown(target, rows) {
  if (!target) return;
  target.innerHTML = rows.map(([key, value]) => `
    <div style="display:flex; justify-content:space-between; font-size:0.82rem; padding:0.25rem 0; border-bottom:1px solid rgba(255,255,255,0.06); gap:1rem;">
      <span style="color:rgba(255,255,255,0.5);">${escapeHtml(key)}</span>
      <span style="color:#ffffff; font-weight:600; text-align:right;">${escapeHtml(value)}</span>
    </div>`).join('');
}

/*
 * Fill a form field from a resolved map link without ever overwriting
 * something the client typed. Fields filled this way are flagged so they are
 * not mistaken for client input later; the flag clears as soon as the client
 * edits the field.
 */
function setAutofilledValue(input, value) {
  if (!input || !value) return;
  if (input.value.trim() && input.dataset.autofilled !== '1') return;

  input.value = value;
  input.dataset.autofilled = '1';

  if (!input.dataset.autofillWatch) {
    input.dataset.autofillWatch = '1';
    input.addEventListener('input', () => {
      delete input.dataset.autofilled;
    });
  }
}

// What the client actually typed (nothing if the field was auto-filled).
function userEnteredValue(input) {
  if (!input || input.dataset.autofilled === '1') return '';
  return input.value.trim();
}

function applyBusinessResolvedAddress(estimate) {
  const resolved = estimate?.resolvedAddress;

  if (!resolved) {
    return;
  }

  const houseInput = el('#houseNum');
  const streetInput = el('#streetName');
  const areaInput = el('#areaName');
  const gpsResult = el('#gpsResult');

  /*
   * Google's own area name for the pin (already matched to VirtuDrop's
   * service-area list by the resolver). The zone table's entry can be a long
   * description, so it is only a fallback.
   */
  const matchedArea =
    resolved.areaName ||
    estimate.matchedArea ||
    '';

  /*
   * Never overwrite what the client typed. Values filled in from a previous
   * link are replaced when a new link is resolved.
   */
  setAutofilledValue(houseInput, resolved.houseNumber);
  setAutofilledValue(streetInput, resolved.streetName);
  setAutofilledValue(areaInput, matchedArea);

  /*
   * Preserve the coordinates so they are saved with the order.
   */
  if (
    gpsResult &&
    Number.isFinite(Number(resolved.latitude)) &&
    Number.isFinite(Number(resolved.longitude))
  ) {
    gpsResult.dataset.lat =
      String(resolved.latitude);

    gpsResult.dataset.lng =
      String(resolved.longitude);

    gpsResult.style.display = 'block';
    gpsResult.style.background = '#E8F3EC';

    gpsResult.textContent =
      `Address identified: ` +
      `${resolved.formattedAddress}. ` +
      `Please review the street name and area.`;

    gpsResult.dataset.resolvedMapsLink =
      el("#mapsLink")?.value.trim() || "";
  }

  /*
   * Keep shared-location mode active. The resolved address is saved
   * for review, but coordinates remain the estimate source of truth.
   */
 }


function promptBusinessManualLocationIfNeeded(estimate) {
  if (
    activeLocTab === 'manual' ||
    estimate?.status !== 'unknown' ||
    !estimate?.debug?.hasCoordinates ||
    estimate?.debug?.addressFound
  ) return;

  const manualButton = all('.loc-tab').find(
    button => button.getAttribute('onclick')?.includes("'manual'")
  );

  if (typeof window.switchLocTab === 'function') {
    window.switchLocTab('manual', manualButton);
  }

  const gpsResult = el('#gpsResult');
  if (gpsResult) {
    gpsResult.style.display = 'block';
    gpsResult.style.background = '#fff4e5';
    gpsResult.textContent = estimate.message;
  }
}

 async function updateBizEstimate() {
  const block = el('#bizEstimateBlock');

  if (!block) {
    console.error(
      '[VirtuDrop Estimate] #bizEstimateBlock was not found.'
    );
    return;
  }

  /*
   * Payment type is not required merely to calculate
   * the delivery location and fee.
   */
  const paymentType =
    el('#paymentType')?.value || '';

  const estimateInput = currentEstimateInput();
   console.log(
    '[VirtuDrop Estimate] Location input:',
    estimateInput
  );
  if (!hasEstimateLocation(estimateInput)) {
      console.log(
        '[VirtuDrop Estimate] Waiting for a location.'
      );

      block.style.display = 'none';
      return;
    }
  
  console.log(
    '[VirtuDrop Estimate] Starting estimate...'
  );
  block.style.display = '';
  setText('#bizEstimateAmount', 'Calculating...');
  setText('#bizEstimateRoute', 'Detecting zone...');
  const breakdownElPre = el('#bizEstimateBreakdown');
  if (breakdownElPre) breakdownElPre.innerHTML = '';

  clearTimeout(bizEstimateTimer);
  bizEstimateTimer = setTimeout(async () => {
    const amountEl = el('#bizEstimateAmount');
    const breakdownEl = el('#bizEstimateBreakdown');
    const routeEl = el('#bizEstimateRoute');
    try {
      const estimate = await withTimeout(estimateDeliveryZone(estimateInput), 16000, {
        status: 'unknown',
        fee: null,
        zoneCode: '',
        zoneName: '',
        region: '',
        matchedArea: '',
        sourceText: '',
        resolvedAddress: null,
        label: 'Location could not be identified',
        message: 'Location lookup timed out. Try again or enter the address manually.',
        debug: { source: 'timeout', hasCoordinates: false, addressFound: false, zonesLoaded: false }
      });
      const previousEstimate = latestBizEstimate;
      const isManualAddressInput = Boolean(estimateInput.streetName || estimateInput.areaName);
      const shouldReusePreviousEstimate = !isManualAddressInput && estimate.status === 'unknown' && estimate.fee === null && previousEstimate?.fee !== null;
      const displayEstimate = shouldReusePreviousEstimate
        ? previousEstimate
        : estimate;
      latestBizEstimate = displayEstimate;
      if (!shouldReusePreviousEstimate) applyBusinessResolvedAddress(displayEstimate);
      promptBusinessManualLocationIfNeeded(displayEstimate);

      if (amountEl) {
        amountEl.textContent = displayEstimate.fee !== null
          ? (displayEstimate.feeLabel || `$${Number(displayEstimate.fee).toFixed(2)} TTD`)
          : displayEstimate.status === 'remote' ? (displayEstimate.feeLabel || 'From $60 TTD') : 'Manual Confirmation';
      }

      if (routeEl) {
        routeEl.textContent = displayEstimate.zoneCode
          ? `${displayEstimate.label} → ${displayEstimate.zoneName} (${displayEstimate.region})`
          : displayEstimate.message;
      }

      const pkgVal = paymentType === 'cod' || paymentType === 'cod-client-delivery' ? (Number(el('#codAmount')?.value) || 0) : 0;
      renderEstimateBreakdown(breakdownEl, formatEstimateRows({ estimate: displayEstimate, paymentType, packageValue: pkgVal }));

    } catch (err) {
      console.error('[VD Estimate] Error:', err);
      latestBizEstimate = null;
      if (amountEl) amountEl.textContent = 'Quote Required';
      if (routeEl) routeEl.textContent = 'Zone to be confirmed by VirtuDrop';
    }
  }, 600);
}
window.updateBizEstimate = updateBizEstimate;

// ── Payment field sync ────────────────────────────────────────────
window.vdSyncBusinessAmountField = function() {
  const paymentType = el('#paymentType')?.value || '';
  const block = el('#codAmountBlock');
  const label = el('#codAmountLabel');
  const settlementBlock = el('#clientFeeSettlementBlock');
  const settlement = el('#clientFeeSettlement');
  if (!block) return;
  if (paymentType === 'cod' || paymentType === 'cod-client-delivery') {
    block.style.display = '';
    if (label) label.textContent = 'Package Value (TTD)';
    el('#codAmount').placeholder = 'e.g. 350.00';
  } else if (paymentType === 'pkg-online') {
    block.style.display = 'none';
  } else if (paymentType === 'all-online') {
    block.style.display = 'none';
  } else {
    block.style.display = 'none';
  }
  if (settlementBlock) settlementBlock.style.display = paymentType === 'all-online' || paymentType === 'cod-client-delivery' ? '' : 'none';
  if (settlement) {
    settlement.required = paymentType === 'all-online' || paymentType === 'cod-client-delivery';
    if (paymentType !== 'all-online' && paymentType !== 'cod-client-delivery') settlement.value = '';
  }
  updateBizEstimate();
};


    function showLoggedOutGate() {
      document.body.style.margin = '0';
      document.body.style.display = 'block';
      document.body.style.minHeight = '100vh';
      document.body.style.background = '#f4f8f7';
      document.body.innerHTML = `
        <div style="min-height:100vh; display:flex; align-items:center; justify-content:center; background:#f4f8f7; padding:1.5rem; font-family:Inter, Arial, sans-serif;">
          <div style="width:min(440px,100%); background:#fff; border-radius:14px; box-shadow:0 12px 35px rgba(13,43,40,0.14); padding:2rem; text-align:center; border-top:4px solid #1F8F52;">
            <h1 style="margin:0 0 0.8rem; color:#122C2A; font-size:1.6rem;">Please log in again</h1>
            <p style="margin:0 0 1.4rem; color:#4a4a4a; line-height:1.6;">Your business dashboard session has ended. Log back in to view protected information.</p>
            <button style="border:0; border-radius:10px; background:#1F8F52; color:#fff; padding:0.85rem 1.4rem; font-weight:700; cursor:pointer;" onclick="window.location.href='auth.html?returnTo=dashboard.html'">Log In</button>
          </div>
        </div>
      `;
    }

    function showDashboardLoadError(message = 'Your dashboard data could not be loaded. Reload the page after the database update is complete.') {
      document.body.style.margin = '0';
      document.body.style.display = 'block';
      document.body.style.minHeight = '100vh';
      document.body.style.background = '#f4f8f7';
      document.body.innerHTML = `
        <div style="min-height:100vh; display:flex; align-items:center; justify-content:center; background:#f4f8f7; padding:1.5rem; font-family:Inter, Arial, sans-serif;">
          <div style="width:min(480px,100%); background:#fff; border-radius:8px; box-shadow:0 12px 35px rgba(13,43,40,0.14); padding:2rem; text-align:center; border-top:4px solid #c94b4b;">
            <h1 style="margin:0 0 0.8rem; color:#122C2A; font-size:1.55rem;">Dashboard unavailable</h1>
            <p style="margin:0 0 1.4rem; color:#4a4a4a; line-height:1.6;">${escapeHtml(message)}</p>
            <div style="display:flex; justify-content:center; gap:0.75rem; flex-wrap:wrap;">
              <button id="dashboardReloadBtn" type="button" style="border:0; border-radius:8px; background:#1F8F52; color:#fff; padding:0.8rem 1.3rem; font-weight:700; cursor:pointer;">Reload</button>
              <button id="dashboardErrorLogoutBtn" type="button" style="border:1px solid #cbdad8; border-radius:8px; background:#fff; color:#122C2A; padding:0.8rem 1.3rem; font-weight:700; cursor:pointer;">Log Out</button>
            </div>
          </div>
        </div>
      `;
      document.getElementById('dashboardReloadBtn')?.addEventListener('click', () => window.location.reload());
      document.getElementById('dashboardErrorLogoutBtn')?.addEventListener('click', async () => {
        await supabase.auth.signOut();
        window.location.href = 'auth.html';
      });
    }

    async function hasActiveSession() {
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        showLoggedOutGate();
        return false;
      }
      return true;
    }

    function installSessionRestoreGuard() {
      window.addEventListener('pageshow', () => { hasActiveSession(); });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') hasActiveSession();
      });
      window.addEventListener('focus', () => { hasActiveSession(); });
    }
    installSessionRestoreGuard();

let currentUser = null;
let profile = null;
let business = null;
// In-app back/forward navigation (see window.switchPanel / recordPanelNav /
// the popstate listener registered in bindUi): browser back / swipe-back
// used to exit straight to the VirtuForms auth page, because switchPanel
// never created any history entries for the browser to step through first.
// This stack mirrors a matching run of history.pushState calls so both the
// native back/forward controls and the in-app buttons move through panels
// instead of leaving the dashboard.
let panelNavStack = ['overview'];
let panelNavPos = 0;
let orders = [];
let remittanceRecords = [];
let catalogItems = [];
let deliveryLinkDrafts = [];
let deliveryLinkDraftItems = [];
let orderCatalogSelection = new Map();
let linkCatalogSelection = new Map();
let editCatalogSelection = new Map();
let editCustomItems = [];
let editCustomItemUidSeq = 1;
let bulkRows = [];
let bulkFileName = '';
let bulkTab = 'all';
let bulkSearchText = '';
let bulkErrorDetailsOpen = false;
let notifications = [];
let notifTab = 'all';
let notifSearchText = '';
let activeLocTab = 'share';
let manualLocationMode = false;
let isSubmittingBusinessOrder = false;
let isSubmittingDeliveryLinkOrder = false;

const panelTitles = {
  overview: 'Overview',
  'new-order': 'New Order',
  'delivery-link': 'My Delivery Link',
  catalog: 'Catalog',
  'bulk-orders': 'Bulk Upload',
  active: 'Orders',
  history: 'Order History',
  'cod-records': 'COD Records',
  notifications: 'Notifications',
  reports: 'Reports',
  scanner: 'Scanner',
  settings: 'Business Profile / Settings'
};

const paymentMap = { cod: 'cod', 'cod-client-delivery': 'cod', 'pkg-online': 'delivery_only', 'all-online': 'prepaid' };
const paymentLabels = { cod: 'Cash on Delivery', delivery_only: 'Delivery Fee Only', prepaid: 'Fully Paid Online' };
const activeStatuses = ['zone_pending', 'pending', 'confirmed', 'assigned', 'out_for_delivery'];
const failedStatuses = ['failed', 'rescheduled'];

/*
 * Orders page (bottom-nav "Orders", #panel-active) state: status tabs plus
 * search/status/zone/date/payment filters, all applied on top of each other.
 * "Exceptions" reuses the same failedStatuses definition as the dedicated
 * Delivery Exceptions page (#panel-failed) so counts always agree between them.
 */
let ordersTab = 'active';
let ordersSearchText = '';
let ordersFilterStatus = '';
let ordersFilterZone = '';
let ordersFilterDate = '';
let ordersFilterPayment = '';
// Set by the Overview attention box: '', 'zone' or 'location'.
let ordersAttention = '';
let zonesForOrdersFilter = null;
const orderZoneCodeCache = new Map();

async function ensureZonesForOrdersFilter() {
  if (zonesForOrdersFilter) return zonesForOrdersFilter;
  try {
    zonesForOrdersFilter = await loadEstimateZones();
  } catch (error) {
    console.warn('Could not load zones for the Orders zone filter:', error);
    zonesForOrdersFilter = [];
  }
  return zonesForOrdersFilter;
}

function populateOrdersZoneFilter() {
  const select = el('#ordersFilterZone');
  if (!select || !zonesForOrdersFilter || !zonesForOrdersFilter.length) return;
  if (select.dataset.populated === 'true') return;
  const current = select.value;
  select.innerHTML = '<option value="">Zone</option>'
    + zonesForOrdersFilter.map(zone => `<option value="${escapeHtml(zone.code)}">${escapeHtml(zone.name || zone.code)}</option>`).join('')
    + '<option value="unassigned">Unassigned</option>';
  select.value = current;
  select.dataset.populated = 'true';
}

function orderZoneCode(order) {
  const areaName = String(order?.area_name || '').trim();
  if (!areaName || !zonesForOrdersFilter || !zonesForOrdersFilter.length) return '';
  const cacheKey = order.id + '|' + areaName;
  if (orderZoneCodeCache.has(cacheKey)) return orderZoneCodeCache.get(cacheKey);
  const match = matchZoneFromText(zonesForOrdersFilter, areaName);
  const code = match?.zone?.code || '';
  orderZoneCodeCache.set(cacheKey, code);
  return code;
}

function orderMatchesDateFilter(order, filterValue) {
  if (!filterValue) return true;
  const created = new Date(order.created_at || 0);
  if (Number.isNaN(created.getTime())) return false;
  const now = new Date();
  if (filterValue === 'today') return created.toDateString() === now.toDateString();
  if (filterValue === '7d') return created.getTime() >= now.getTime() - 7 * 24 * 60 * 60 * 1000;
  if (filterValue === '30d') return created.getTime() >= now.getTime() - 30 * 24 * 60 * 60 * 1000;
  if (filterValue === 'month') return created.getFullYear() === now.getFullYear() && created.getMonth() === now.getMonth();
  return true;
}

function orderMatchesSearch(order, query) {
  if (!query) return true;
  const haystack = [order.order_number, order.customer_name, order.customer_phone, order.area_name]
    .map(value => String(value || '').toLowerCase())
    .join(' ');
  return haystack.includes(query);
}

function ordersTabFilter(order) {
  if (ordersTab === 'active') return activeStatuses.includes(order.order_status);
  if (ordersTab === 'completed') return order.order_status === 'delivered';
  if (ordersTab === 'exceptions') return failedStatuses.includes(order.order_status);
  return true; // 'all'
}

// Which "needs attention" group an order is in. Each order is in one at most.
function orderAttentionType(order) {
  if (failedStatuses.includes(order.order_status)) return 'exceptions';
  if (!activeStatuses.includes(order.order_status)) return '';
  if (order.order_status === 'zone_pending' || order.zone_status === 'pending') return 'zone';
  return labelAddress(order) === 'Address pending' ? 'location' : '';
}

function filteredOrdersForOrdersPanel() {
  const query = ordersSearchText.trim().toLowerCase();
  return orders.filter(order => {
    if (!ordersTabFilter(order)) return false;
    if (ordersAttention && orderAttentionType(order) !== ordersAttention) return false;
    if (ordersFilterStatus && order.order_status !== ordersFilterStatus) return false;
    if (ordersFilterPayment && order.payment_type !== ordersFilterPayment) return false;
    if (!orderMatchesDateFilter(order, ordersFilterDate)) return false;
    if (ordersFilterZone) {
      const code = orderZoneCode(order);
      if (ordersFilterZone === 'unassigned' ? Boolean(code) : code !== ordersFilterZone) return false;
    }
    if (!orderMatchesSearch(order, query)) return false;
    return true;
  });
}

/*
 * Order History page (sidebar "Order History", #panel-history) state:
 * status tabs, search and a relative date filter, plus simple "Load More"
 * pagination so a long history doesn't render hundreds of rows at once.
 * Reuses orderMatchesDateFilter/orderMatchesSearch from the Orders page
 * above, and its own .history-tab class (not .orders-tab) so the two
 * pages' click-listeners never collide.
 */
let historyTab = 'all';
let historySearchText = '';
let historyFilterDateFrom = '';
let historyFilterDateTo = '';
const HISTORY_PAGE_SIZE = 40;
let historyVisibleCount = HISTORY_PAGE_SIZE;

function baseHistoryOrders() {
  return orders.filter(order => !activeStatuses.includes(order.order_status));
}

// An order counts as "Returned" once VirtuDrop has actually completed (or is
// actively working) a return of the parcel to the business -- there's no
// dedicated order_status for this, it's layered on top of whatever status
// the order already has (almost always "cancelled", occasionally "failed"),
// via return_to_client_status / delivery_return_required. Checked ahead of
// the Failed/Cancelled tabs below so a returned order only ever counts once.
function isReturnedOrder(order) {
  return order.return_to_client_status === 'completed' || order.delivery_return_required === true;
}

function historyTabFilter(order) {
  if (historyTab === 'delivered') return order.order_status === 'delivered';
  if (historyTab === 'returned') return isReturnedOrder(order);
  if (historyTab === 'failed') return failedStatuses.includes(order.order_status) && !isReturnedOrder(order);
  if (historyTab === 'cancelled') return ['cancelled', 'rejected'].includes(order.order_status) && !isReturnedOrder(order);
  return true; // 'all'
}

// Order History's own From/To date-range picker (matches the approved
// mock) -- kept separate from orderMatchesDateFilter's relative-range
// dropdown above, which Orders/COD/Exceptions still use unchanged.
function orderMatchesDateRange(order, fromValue, toValue) {
  if (!fromValue && !toValue) return true;
  const created = new Date(order.created_at || 0);
  if (Number.isNaN(created.getTime())) return false;
  if (fromValue && created.getTime() < new Date(`${fromValue}T00:00:00`).getTime()) return false;
  if (toValue && created.getTime() > new Date(`${toValue}T23:59:59.999`).getTime()) return false;
  return true;
}

function filteredHistoryOrders() {
  const query = historySearchText.trim().toLowerCase();
  return baseHistoryOrders().filter(order => {
    if (!historyTabFilter(order)) return false;
    if (!orderMatchesDateRange(order, historyFilterDateFrom, historyFilterDateTo)) return false;
    if (!orderMatchesSearch(order, query)) return false;
    return true;
  });
}

/*
 * COD Records page (sidebar "COD Records", #panel-cod-records): four tabs
 * -- Overview / Collections / Settlements / Statement -- sharing one set of
 * orders and one status model so nothing is computed twice. Collections
 * reuses orderMatchesDateFilter/orderMatchesSearch from the Orders/History
 * pages above; Settlements reuses the shared remittanceTableRowsHtml()
 * helper (there used to be a separate standalone Remittance page -- it
 * was removed since Settlements already showed the same data), so there
 * is one renderer for VirtuDrop's remittance batches, not two copies of it.
 */
let codTab = 'overview';
let codSearchText = '';
let codFilterStatus = '';
let codFilterDate = '';
let codStatementPeriod = 'month';

function codOrders() {
  return orders.filter(order => ['cod', 'delivery_only'].includes(order.payment_type));
}

// Mirrors the status logic the original COD page used inline, named so
// Overview's breakdown and Collections' filter/badge always agree.
function codOrderStatusKey(order) {
  if (order.remittance_status === 'paid') return 'remitted';
  if (order.payment_status === 'reconciled') return 'reconciled';
  if (order.payment_status === 'disputed') return 'disputed';
  if (order.order_status === 'delivered') return 'awaiting';
  return 'pending';
}

const codStatusLabels = {
  pending: 'Pending Collection',
  awaiting: 'Awaiting Reconciliation',
  reconciled: 'Reconciled / Ready',
  disputed: 'Disputed',
  remitted: 'Remitted'
};

function filteredCodOrders() {
  const query = codSearchText.trim().toLowerCase();
  return codOrders().filter(order => {
    if (codFilterStatus && codOrderStatusKey(order) !== codFilterStatus) return false;
    if (!orderMatchesDateFilter(order, codFilterDate)) return false;
    if (!orderMatchesSearch(order, query)) return false;
    return true;
  });
}

/*
 * Delivery Exceptions page (sidebar "Delivery Exceptions", #panel-failed):
 * orders that failed, were rescheduled, refused, cancelled or rejected,
 * grouped into the same 4 categories as the approved mock (No Answer /
 * Rescheduled / Refused & Cancelled / Address Issue), with search and a
 * relative date filter reusing orderMatchesDateFilter/orderMatchesSearch.
 *
 * "Address Issue" has no backing field in the live order data yet (the
 * real delivery_outcome values are delivered/no_response/refused/
 * reschedule_requested -- see admin-dashboard.html) -- the tab is built
 * and ready, but will stay empty until VirtuDrop adds that outcome type.
 */
let exceptionTab = 'all';
let exceptionSearchText = '';
let exceptionFilterDate = '';
const EXCEPTION_RETENTION_DAYS = 30;
const exceptionStatuses = ['failed', 'rescheduled', 'cancelled', 'rejected'];
const exceptionOutcomes = ['no_response', 'refused', 'reschedule_requested'];

function exceptionCategory(order) {
  if (order.delivery_outcome === 'no_response') return 'no_answer';
  if (order.order_status === 'rescheduled' || order.delivery_outcome === 'reschedule_requested') return 'rescheduled';
  if (['cancelled', 'rejected'].includes(order.order_status) || order.delivery_outcome === 'refused') return 'cancelled';
  return 'other';
}

const exceptionCategoryLabels = {
  no_answer: 'No Answer',
  rescheduled: 'Rescheduled',
  cancelled: 'Refused / Cancelled',
  address_issue: 'Address Issue',
  other: 'Exception'
};

function baseExceptionOrders() {
  const cutoff = Date.now() - EXCEPTION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return orders.filter(order => {
    if (!exceptionStatuses.includes(order.order_status) && !exceptionOutcomes.includes(order.delivery_outcome)) return false;
    // Cancelled/rejected orders are a dead end -- nothing will ever move
    // them off this page on its own, so (per the approved mock's note)
    // they drop off the list automatically after 30 days.
    if (['cancelled', 'rejected'].includes(order.order_status)) {
      const updated = new Date(order.updated_at || order.created_at || 0).getTime();
      if (updated < cutoff) return false;
    }
    return true;
  });
}

function exceptionTabFilter(order) {
  if (exceptionTab === 'all') return true;
  return exceptionCategory(order) === exceptionTab;
}

function filteredExceptionOrders() {
  const query = exceptionSearchText.trim().toLowerCase();
  return baseExceptionOrders().filter(order => {
    if (!exceptionTabFilter(order)) return false;
    if (!orderMatchesDateFilter(order, exceptionFilterDate)) return false;
    if (!orderMatchesSearch(order, query)) return false;
    return true;
  });
}

// Mirrors the structured fields an admin can set (redelivery_scheduled_at,
// redelivery_requested_date, rejection_reason, delivery_outcome_notes) into
// the same kind of plain-English "what happens next" line the approved
// mock shows on every card.
function exceptionNextStepsText(order) {
  if (['cancelled', 'rejected'].includes(order.order_status)) {
    const label = order.order_status === 'cancelled' ? 'Cancelled' : 'Rejected';
    return order.rejection_reason ? `${label} — ${order.rejection_reason}` : `${label}. Contact VirtuDrop for details.`;
  }
  if (order.redelivery_request_status === 'requested') return order.redelivery_request_date ? `Redelivery requested for ${formatDate(order.redelivery_request_date)}. VirtuDrop will confirm.` : 'Redelivery requested. VirtuDrop will confirm the date.';
  if (order.redelivery_scheduled_at) return `Second attempt scheduled ${formatDate(order.redelivery_scheduled_at)}.`;
  if (order.redelivery_requested_date) return `Customer requested ${formatDate(order.redelivery_requested_date)}.`;
  if (order.delivery_outcome_notes) return order.delivery_outcome_notes;
  if (order.delivery_outcome === 'no_response') return 'Will retry delivery on the next scheduled run.';
  return 'Contact VirtuDrop to confirm next steps.';
}

function exceptionTableRow(order) {
  const { itemText, qty } = orderItemSummary(order);
  return `
    <tr class="order-clickable" onclick="openOrderDetails('${order.id}')">
      <td style="padding:0.9rem 1rem; font-family:'Courier New',monospace; font-size:0.85rem; color:#1F8F52;"><strong><button type="button" class="order-detail-link" onclick="event.stopPropagation(); openOrderDetails('${order.id}')">${escapeHtml(order.order_number)}</button></strong></td>
      <td style="padding:0.9rem 1rem;"><span class="business-customer-name">${escapeHtml(customerDisplayName(order))}</span></td>
      <td style="padding:0.9rem 1rem;">${escapeHtml(order.area_name || '—')}</td>
      <td style="padding:0.9rem 1rem; font-size:0.85rem; color:#6a6a6a;">${escapeHtml(itemText)}${qty > 1 ? ` × ${qty}` : ''}</td>
      <td style="padding:0.9rem 1rem;">${formatDate(order.updated_at || order.created_at)}</td>
      <td style="padding:0.9rem 1rem; text-align:center;"><span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span></td>
      <td style="padding:0.9rem 1rem; font-size:0.85rem; color:#4a4a4a;">${escapeHtml(exceptionNextStepsText(order))}</td>
    </tr>
  `;
}

function exceptionCardHtml(order) {
  const { itemText, qty } = orderItemSummary(order);
  return `
    <div class="order-card exception-card order-clickable" onclick="openOrderDetails('${order.id}')">
      <div class="order-card-top">
        <div style="display:flex; align-items:center; gap:0.55rem; min-width:0; flex-wrap:wrap;">
          <span class="order-card-id">${escapeHtml(order.order_number)}</span>
          <span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span>
        </div>
        ${orderKebabMenu(order)}
      </div>
      <div class="order-card-route">${escapeHtml(customerDisplayName(order))}</div>
      <div class="business-order-location">${escapeHtml(order.area_name || orderLocationSummary(order))}</div>
      <div class="order-card-meta">
        <span>${escapeHtml(itemText)}${qty > 1 ? ` × ${qty}` : ''}</span>
        <span>${formatDate(order.updated_at || order.created_at)}</span>
      </div>
      <div class="exception-next-steps">
        <div>
          <div class="exception-next-steps-label">What happens next</div>
          <div class="exception-next-steps-text">${escapeHtml(exceptionNextStepsText(order))}</div>
        </div>
        <svg class="exception-next-steps-chevron" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"></path></svg>
      </div>
    </div>
  `;
}

function el(selector) {
  return document.querySelector(selector);
}

function all(selector) {
  return Array.from(document.querySelectorAll(selector));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  }[char]));
}

function money(value) {
  return `TTD $${Number(value || 0).toFixed(2)}`;
}

// Displays any stored T&T phone number as 868-XXX-XXXX, however it was
// saved (with or without the 868 prefix, with or without dashes). Falls
// back to whatever was stored if it isn't a recognisable 7-digit local
// number, so odd legacy data never disappears, it just won't be reformatted.
function formatPhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1868')) digits = digits.slice(4);
  else if (digits.length === 10 && digits.startsWith('868')) digits = digits.slice(3);
  if (digits.length !== 7) return phone || '';
  return `868-${digits.slice(0, 3)}-${digits.slice(3)}`;
}

function orderPackageAmount(order) {
  return Number(order?.package_value ?? order?.cod_amount ?? 0);
}

function orderDeliveryCost(order) {
  // Until the zone is confirmed, delivery_fee is 0 (not empty), so fall back to the
  // price the business set (YD Harvest) or the estimate.
  const confirmed = Number(order?.delivery_fee ?? 0);
  if (confirmed > 0) return confirmed;
  const preset = Number(order?.client_set_delivery_fee ?? 0);
  if (preset > 0) return preset;
  return Number(order?.estimated_fee ?? 0);
}

function orderFullAmount(order) {
  return orderPackageAmount(order) + orderDeliveryCost(order);
}

function orderAmountSummary(order) {
  const total = orderFullAmount(order);
  const customerPays = Number(order?.driver_amount_to_collect ?? order?.customer_amount_due ?? 0);
  const businessPays = Number(order?.client_amount_due ?? 0);
  return { total, customerPays, businessPays };
}

function orderAmountSummaryHtml(order, compact = false) {
  const amounts = orderAmountSummary(order);
  const parts = [`Order total: <strong>${money(amounts.total)}</strong>`];
  if (!compact) {
    parts.push(`Customer pays: ${money(amounts.customerPays)}`);
    if (amounts.businessPays > 0) parts.push(`Business pays: ${money(amounts.businessPays)}`);
  }
  return parts.join(compact ? ' · ' : '<br>');
}

// The "Order Summary" box on the order details view: delivery cost, order
// total, customer pays (and business pays, when there is one) as rows with
// the dollar amounts lined up along the right edge, rather than the inline
// "label: amount" sentence orderAmountSummaryHtml() above renders for the
// compact table/card views -- those stay on that helper unchanged.
function orderDetailAmountRowsHtml(order) {
  const amounts = orderAmountSummary(order);
  const rows = [
    ['Delivery Cost', orderDeliveryCost(order)],
    ['Order Total', amounts.total],
    ['Customer Pays', amounts.customerPays]
  ];
  if (amounts.businessPays > 0) rows.push(['Business Pays', amounts.businessPays]);
  return `<div class="order-amount-rows">${rows.map(([label, amount]) => `
      <div class="order-amount-row"><span>${escapeHtml(label)}</span><span class="order-amount-value">${escapeHtml(money(amount))}</span></div>
    `).join('')}</div>`;
}

// Flat (unboxed) version of the rows above for the redesigned Order Details
// card: Delivery Cost / Order Total as plain lines, then whichever "pays"
// figure(s) apply in a highlighted bar -- the one thing on the card that's
// meant to visually stand out, per the agreed mock-up.
function orderDetailAmountFlatHtml(order) {
  const amounts = orderAmountSummary(order);
  const plainRows = [
    ['Delivery Cost', orderDeliveryCost(order)],
    ['Order Total', amounts.total]
  ];
  const payRows = [['Customer Pays', amounts.customerPays]];
  if (amounts.businessPays > 0) payRows.push(['Business Pays', amounts.businessPays]);
  return `
    <div class="order-amount-rows-flat">${plainRows.map(([label, amount]) => `
      <div class="order-amount-row"><span>${escapeHtml(label)}</span><span class="order-amount-value">${escapeHtml(money(amount))}</span></div>
    `).join('')}</div>
    ${payRows.map(([label, amount]) => `<div class="order-pays-highlight"><span>${escapeHtml(label)}</span><span>${escapeHtml(money(amount))}</span></div>`).join('')}
  `;
}

// A map link is never shown as the address: "Open Location" opens the map instead.
function addressWithoutLinks(value) {
  return String(value || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/^[\s,|:-]+|[\s,|:-]+$/g, '')
    .replace(/,?\s*Trinidad and Tobago$/i, '');
}

// Street and area looked up from the pin, for orders saved with only a map link.
// Kept for this visit only: nothing is written to the order.
const pinnedAddresses = new Map();
const pinnedLookups = new Map();

// Includes the pin itself, so an edited location is looked up again.
function pinnedKey(order) {
  return [order.id, order.latitude, order.longitude, order.maps_link].join('|');
}

function typedAddress(order) {
  return [order.house_number, order.street_name, order.area_name].filter(Boolean).join(', ')
    || addressWithoutLinks(order.delivery_address);
}

function labelAddress(order) {
  const hasPin = order.maps_link || order.latitude || /https?:\/\//i.test(order.delivery_address || '');
  return typedAddress(order)
    || pinnedAddresses.get(pinnedKey(order))
    || addressWithoutLinks(order.location_resolved_address)
    || (hasPin ? 'Pinned location' : 'Address pending');
}

// Resolves to true when a street or area was found. Asks Google once per pin.
function lookUpPinnedAddress(order) {
  const key = pinnedKey(order);
  if (!pinnedLookups.has(key)) pinnedLookups.set(key, findPinnedAddress(order, key));
  return pinnedLookups.get(key);
}

// Fills in the lists for the newest link-only orders still being delivered.
async function fillPinnedAddresses() {
  const waiting = orders
    .filter(order => activeStatuses.includes(order.order_status) && !typedAddress(order) && !pinnedLookups.has(pinnedKey(order)))
    .slice(0, 20);
  if (!waiting.length) return;
  const found = await Promise.all(waiting.map(lookUpPinnedAddress));
  if (found.some(Boolean)) renderAll();
}

async function findPinnedAddress(order, key) {
  if (typedAddress(order)) return false;
  const link = order.maps_link || String(order.delivery_address || '').match(/https?:\/\/\S+/i)?.[0];
  const payload = order.latitude && order.longitude
    ? { latitude: Number(order.latitude), longitude: Number(order.longitude) }
    : link ? { mapsLink: link } : null;
  if (!payload) return false;
  try {
    const found = await resolveGoogleLocation(payload);
    const text = [found?.houseNumber, found?.streetName, found?.areaName].filter(Boolean).join(', ');
    if (text) pinnedAddresses.set(key, text);
    return Boolean(text);
  } catch (error) {
    console.warn('Could not look up the address for', order.order_number, error);
    return false;
  }
}

function labelCollectAmount(order) {
  if (order.financial_model_version >= 2) return Number(order.driver_amount_to_collect || 0);
  if (order.payment_type === 'prepaid') return 0;
  if (order.payment_type === 'delivery_only') return Number(order.delivery_fee || 0);
  return Number(order.cod_amount || 0) + Number(order.delivery_fee || 0);
}

    const showToast = message => window.vdNotify("Delivery Label", message, "info");

    function labelCanvasRoundRect(ctx, x, y, width, height, radius) {
      const r = Math.min(radius, width / 2, height / 2);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + width, y, x + width, y + height, r);
      ctx.arcTo(x + width, y + height, x, y + height, r);
      ctx.arcTo(x, y + height, x, y, r);
      ctx.arcTo(x, y, x + width, y, r);
      ctx.closePath();
    }

    let labelQrLoader = null;
    function labelLoadQr() {
      if (window.qrcode) return Promise.resolve(window.qrcode);
      if (!labelQrLoader) {
        labelQrLoader = new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = new URL('/virtudrop/qrcode-generator.js', window.location.href).href;
          s.onload = () => window.qrcode ? resolve(window.qrcode) : reject(new Error('QR code tool did not load.'));
          s.onerror = () => { labelQrLoader = null; reject(new Error('QR code tool did not load.')); };
          document.head.appendChild(s);
        });
      }
      return labelQrLoader;
    }

    // Draws a QR code (white square with quiet border) with its top-left at (x, y), total size px.
    async function labelCanvasQr(ctx, text, x, y, size) {
      const qrcode = await labelLoadQr();
      const qr = qrcode(0, 'M');
      qr.addData(String(text));
      qr.make();
      const n = qr.getModuleCount();
      const quiet = 1;
      const cell = Math.floor(size / (n + quiet * 2));
      const used = cell * (n + quiet * 2);
      const ox = x + Math.floor((size - used) / 2);
      const oy = y + Math.floor((size - used) / 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(ox, oy, used, used);
      ctx.fillStyle = '#000000';
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect(ox + (c + quiet) * cell, oy + (r + quiet) * cell, cell, cell);
      }
    }

    function labelCanvasWrapText(ctx, text, x, y, maxWidth, lineHeight, maxLines = 4, align = 'center') {
      const words = String(text || '').trim().split(/\s+/).filter(Boolean);
      if (!words.length) return y;
      const lines = [];
      let line = '';

      words.forEach(word => {
        const testLine = line ? `${line} ${word}` : word;
        if (ctx.measureText(testLine).width > maxWidth && line) {
          lines.push(line);
          line = word;
        } else {
          line = testLine;
        }
      });
      if (line) lines.push(line);

      const visibleLines = lines.slice(0, maxLines);
      if (lines.length > maxLines) {
        let finalLine = visibleLines[maxLines - 1];
        while (finalLine.length && ctx.measureText(`${finalLine}…`).width > maxWidth) {
          finalLine = finalLine.slice(0, -1);
        }
        visibleLines[maxLines - 1] = `${finalLine.trim()}…`;
      }

      ctx.textAlign = align;
      visibleLines.forEach((value, index) => ctx.fillText(value, x, y + (index * lineHeight)));
      return y + ((visibleLines.length - 1) * lineHeight);
    }

    function labelCanvasImage(url) {
      return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('The VirtuDrop logo could not be loaded.'));
        image.src = url;
      });
    }

    function labelCanvasCircleIcon(ctx, cx, cy, radius, painter) {
      const gradient = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
      gradient.addColorStop(0, '#00998f');
      gradient.addColorStop(1, '#00585b');
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.fillStyle = '#ffffff';
      ctx.lineWidth = Math.max(4, radius * 0.095);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      painter(ctx, cx, cy, radius);
      ctx.restore();
    }

    function labelCanvasUserIcon(ctx, cx, cy, radius) {
      ctx.beginPath();
      ctx.arc(cx, cy - radius * 0.25, radius * 0.22, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy + radius * 0.35, radius * 0.42, Math.PI, 0);
      ctx.lineTo(cx + radius * 0.42, cy + radius * 0.47);
      ctx.lineTo(cx - radius * 0.42, cy + radius * 0.47);
      ctx.closePath();
      ctx.fill();
    }

    function labelCanvasPackageIcon(ctx, cx, cy, radius) {
      const s = radius * 0.82;
      ctx.beginPath();
      ctx.moveTo(cx, cy - s * 0.68);
      ctx.lineTo(cx + s * 0.72, cy - s * 0.3);
      ctx.lineTo(cx, cy + s * 0.08);
      ctx.lineTo(cx - s * 0.72, cy - s * 0.3);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - s * 0.72, cy - s * 0.3);
      ctx.lineTo(cx - s * 0.72, cy + s * 0.48);
      ctx.lineTo(cx, cy + s * 0.88);
      ctx.lineTo(cx + s * 0.72, cy + s * 0.48);
      ctx.lineTo(cx + s * 0.72, cy - s * 0.3);
      ctx.moveTo(cx, cy + s * 0.08);
      ctx.lineTo(cx, cy + s * 0.88);
      ctx.stroke();
    }

    function labelCanvasPhoneIcon(ctx, cx, cy, radius) {
      ctx.font = `700 ${Math.round(radius * 1.05)}px Arial, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('☎', cx, cy + 1);
      ctx.textBaseline = 'alphabetic';
    }

    function labelCanvasStarIcon(ctx, cx, cy, radius) {
      const outer = radius * 0.58;
      const inner = outer * 0.45;
      ctx.beginPath();
      for (let i = 0; i < 10; i += 1) {
        const angle = (-Math.PI / 2) + (i * Math.PI / 5);
        const r = i % 2 === 0 ? outer : inner;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
    }

    function labelCanvasInstagramIcon(ctx, cx, cy, size, teal) {
      ctx.save();
      ctx.strokeStyle = teal;
      ctx.lineWidth = 5;
      ctx.lineJoin = 'round';
      labelCanvasRoundRect(ctx, cx - size / 2, cy - size / 2, size, size, size * 0.22);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.22, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = teal;
      ctx.beginPath();
      ctx.arc(cx + size * 0.27, cy - size * 0.27, size * 0.055, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function labelCanvasFacebookIcon(ctx, cx, cy, radius, teal) {
      ctx.save();
      ctx.fillStyle = teal;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(radius * 1.55)}px Arial, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('f', cx + 1, cy + radius * 0.13);
      ctx.restore();
    }

    window.printDeliveryLabel = async function(orderId, options = {}) {
      const order = orders.find(item => item.id === orderId);
      if (!order) {
        showToast('Order not found.');
        return false;
      }

      const isBulk = Boolean(options.bulk);
      if (!isBulk) showToast('Preparing JPEG label...');

      try {
        if (document.fonts?.ready) await document.fonts.ready;

        const canvas = document.createElement('canvas');
        canvas.width = 1200;
        canvas.height = 1800;
        const ctx = canvas.getContext('2d');
        const teal = '#006b69';
        const black = '#090909';
        const lightText = '#252525';
        const left = 100;
        const right = 1100;
        const middle = 600;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.strokeStyle = teal;
        ctx.lineWidth = 7;
        labelCanvasRoundRect(ctx, 30, 30, 1140, 1740, 52);
        ctx.stroke();

        const logoUrl = new URL('/virtudrop/assets/logo.png', window.location.href).href;
        let headerRuleY = 520;
        try {
          const logo = await labelCanvasImage(logoUrl);
          const maxWidth = 860;
          const maxHeight = 390;
          const scale = Math.min(maxWidth / logo.naturalWidth, maxHeight / logo.naturalHeight);
          const drawWidth = logo.naturalWidth * scale;
          const drawHeight = logo.naturalHeight * scale;
          const logoX = (canvas.width - drawWidth) / 2;
          const logoY = 50;
          ctx.drawImage(logo, logoX, logoY, drawWidth, drawHeight);

          ctx.fillStyle = teal;
          ctx.font = '600 24px Inter, Arial, sans-serif';
          ctx.textAlign = 'center';
          ctx.letterSpacing = '2px';
          ctx.fillText('PROFESSIONAL  •  STRUCTURED  •  RELIABLE', logoX + (drawWidth / 2), logoY + drawHeight + 46);
          ctx.letterSpacing = '0px';
          headerRuleY = Math.max(520, logoY + drawHeight + 92);
        } catch (logoError) {
          ctx.fillStyle = teal;
          ctx.font = '800 94px Inter, Arial, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('VirtuDrop', 600, 285);
          ctx.font = '600 24px Inter, Arial, sans-serif';
          ctx.letterSpacing = '2px';
          ctx.fillText('PROFESSIONAL  •  STRUCTURED  •  RELIABLE', 600, 350);
          ctx.letterSpacing = '0px';
        }

        const drawRule = y => {
          ctx.strokeStyle = teal;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(right, y);
          ctx.stroke();
        };
        drawRule(headerRuleY);

        ctx.fillStyle = teal;
        ctx.textAlign = 'left';
        ctx.font = '800 29px Inter, Arial, sans-serif';
        ctx.fillText('ORDER #', 110, 610);
        ctx.fillStyle = black;
        ctx.font = '800 48px Inter, Arial, sans-serif';
        const orderNumber = String(order.order_number || 'Pending');
        labelCanvasWrapText(ctx, orderNumber, 110, 688, 430, 52, 2, 'left');

        ctx.strokeStyle = teal;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(middle, 565);
        ctx.lineTo(middle, 730);
        ctx.stroke();

        ctx.fillStyle = teal;
        ctx.font = '800 29px Inter, Arial, sans-serif';
        ctx.fillText('DATE', 740, 610);
        ctx.fillStyle = black;
        ctx.font = '500 34px Inter, Arial, sans-serif';
        const labelDate = new Date(order.created_at || Date.now()).toLocaleDateString('en-TT', {
          year: 'numeric', month: 'long', day: 'numeric'
        });
        ctx.fillText(labelDate, 740, 685);
        drawRule(770);

        const legacyAddress = /^https?:\/\//i.test(String(order.delivery_address || '')) ? '' : order.delivery_address;
        const addressLine1 = [order.house_number, order.street_name].filter(Boolean).join(' ') || legacyAddress || 'Street pending';
        const addressLine2 = order.area_name || 'Area pending';
        const itemText = order.external_item_number || order.customer_notes || 'Package';
        const quantity = String(order.checked_in_parcel_count || 1);

        labelCanvasCircleIcon(ctx, 320, 875, 50, labelCanvasUserIcon);
        ctx.fillStyle = teal;
        ctx.font = '800 28px Inter, Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('SHIP TO:', 320, 980);
        ctx.fillStyle = black;
        ctx.font = '800 38px Inter, Arial, sans-serif';
        let shipY = labelCanvasWrapText(ctx, order.customer_name || 'Customer', 320, 1045, 430, 44, 2, 'center');
        ctx.fillStyle = lightText;
        ctx.font = '500 27px Inter, Arial, sans-serif';
        shipY = labelCanvasWrapText(ctx, addressLine1, 320, shipY + 62, 430, 36, 3, 'center');
        shipY = labelCanvasWrapText(ctx, addressLine2, 320, shipY + 45, 430, 36, 2, 'center');

        labelCanvasCircleIcon(ctx, 170, 1320, 44, labelCanvasPhoneIcon);
        ctx.fillStyle = teal;
        ctx.font = '800 27px Inter, Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('PHONE:', 235, 1310);
        ctx.fillStyle = black;
        ctx.font = '500 29px Inter, Arial, sans-serif';
        ctx.fillText(order.customer_phone ? formatPhone(order.customer_phone) : 'Not provided', 235, 1355);

        ctx.strokeStyle = teal;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(middle, 820);
        ctx.lineTo(middle, 1395);
        ctx.stroke();

        labelCanvasCircleIcon(ctx, 880, 875, 50, labelCanvasPackageIcon);
        ctx.fillStyle = teal;
        ctx.font = '800 28px Inter, Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('ITEM / CONTENTS:', 880, 980);
        ctx.fillStyle = black;
        ctx.font = '800 36px Inter, Arial, sans-serif';
        const itemBottom = labelCanvasWrapText(ctx, itemText, 880, 1045, 430, 43, 4, 'center');

        ctx.font = '700 27px Inter, Arial, sans-serif';
        ctx.fillStyle = black;
        let detailY = Math.max(itemBottom + 80, 1210);
        const details = [
          `Business: ${business?.business_name || "Business Client"}`,
          `Qty: ${quantity}`
        ];
        details.forEach(detail => {
          detailY = labelCanvasWrapText(ctx, detail, 880, detailY, 430, 35, 2, 'center') + 47;
        });

        ctx.fillStyle = teal;
        ctx.font = '800 29px Inter, Arial, sans-serif';
        labelCanvasWrapText(ctx, `PRICE: ${money(labelCollectAmount(order))}`, 880, detailY, 430, 35, 1, 'center');

        drawRule(1420);
        labelCanvasCircleIcon(ctx, 600, 1495, 47, labelCanvasStarIcon);
        ctx.fillStyle = teal;
        ctx.font = '800 28px Inter, Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('LEAVE A REVIEW', 600, 1585);
        ctx.fillStyle = black;
        ctx.font = '500 25px Inter, Arial, sans-serif';
        ctx.fillText('Love our service?', 600, 1625);
        ctx.fillText('Your feedback means a lot to us!', 600, 1660);

        drawRule(1695);
        try {
          await labelCanvasQr(ctx, orderNumber, 830, 1428, 250);
          ctx.fillStyle = teal;
          ctx.font = '800 20px Inter, Arial, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('SCAN AT HUB', 955, 1689);
        } catch (qrError) {
          console.warn('QR code skipped on label:', qrError);
        }
        ctx.fillStyle = teal;
        ctx.font = '800 47px Inter, Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('Thank you!', 130, 1760);

        ctx.strokeStyle = teal;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(560, 1715);
        ctx.lineTo(560, 1768);
        ctx.stroke();

        labelCanvasInstagramIcon(ctx, 690, 1740, 54, teal);
        labelCanvasFacebookIcon(ctx, 785, 1740, 29, teal);
        ctx.fillStyle = teal;
        ctx.font = '700 28px Inter, Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('@VirtuForms', 835, 1750);

        const jpegBlob = await new Promise((resolve, reject) => {
          canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not create the JPEG image.')), 'image/jpeg', 0.95);
        });
        const fileUrl = URL.createObjectURL(jpegBlob);
        const anchor = document.createElement('a');
        const safeOrderNumber = orderNumber.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'Order';
        anchor.href = fileUrl;
        anchor.download = `VirtuDrop-Label-${safeOrderNumber}.jpg`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(fileUrl), 1500);

        if (!isBulk) showToast('JPEG label downloaded.');
        return true;
      } catch (error) {
        console.error('Label download failed:', error);
        showToast(error?.message || 'The label could not be downloaded.');
        return false;
      }
    };

    window.downloadDeliveryLabel = window.printDeliveryLabel;

function formatDate(value) {
  if (!value) return '—';
  const dateValue = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? `${value}T12:00:00` : value;
  return new Date(dateValue).toLocaleDateString('en-TT', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('en-TT', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function localDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function collectionAmount(order) {
  if (order.financial_model_version >= 2 && order.driver_amount_to_collect !== null) {
    return Number(order.driver_amount_to_collect || 0);
  }
  if (order.payment_type === 'prepaid') return 0;
  if (order.payment_type === 'delivery_only') return Number(order.delivery_fee || 0);
  return Number(order.cod_amount || 0);
}

function clientPayout(order) {
  if (order.financial_model_version >= 2) return Number(order.remittance_net_amount ?? order.client_remittance_amount ?? 0);
  if (order.payment_type !== 'cod') return 0;
  return Math.max(Number(order.cod_amount || 0) - Number(order.delivery_fee || 0), 0);
}

// Shared by Remittance and COD Records > Settlements, so both read the
// payout amount off a remittance record the same way.
function remittanceNetAmount(record) {
  return Number(record?.net_amount ?? record?.amount ?? 0);
}

function statusLabel(status) {
  const labels = {
    zone_pending: 'Pending Zone',
    pending: 'Pending',
    confirmed: 'Confirmed',
    assigned: 'Assigned',
    out_for_delivery: 'Out for Delivery',
    delivered: 'Delivered',
    failed: 'Failed',
    rescheduled: 'Rescheduled',
    cancelled: 'Cancelled',
    rejected: 'Rejected'
  };
  return labels[status] || String(status || 'Pending').replaceAll('_', ' ');
}

function deliveryOutcomeLabel(order) {
  const labels = {
    delivered: 'Delivered',
    no_response: 'Failed – No Answer',
    refused: 'Customer Refused',
    reschedule_requested: 'Reschedule Requested'
  };
  // A completed/in-progress return to the business takes precedence over
  // the generic "Cancelled" status label it's layered on top of (there's
  // no dedicated order_status for this -- see isReturnedOrder()), so it
  // reads as "Returned" everywhere this label is shown, matching the
  // Returned tab/stat already shown on Order History.
  if (isReturnedOrder(order)) {
    return 'Returned';
  }
  const outcome = order?.delivery_outcome;
  // A stale "delivered" outcome left over from an earlier attempt should
  // never override the order's current status once that status says the
  // order is no longer delivered (e.g. it was later reopened as failed or
  // rescheduled). The other outcome labels (no_response/refused/reschedule
  // requested) are legitimate, more specific explanations for an exception
  // order, so only "delivered" needs this guard.
  if (outcome === 'delivered' && order?.order_status !== 'delivered') {
    return statusLabel(order?.order_status);
  }
  return labels[outcome] || statusLabel(order?.order_status);
}

function parcelStatusLabel(status) {
  const labels = {
    legacy_untracked: 'Legacy / Not Tracked',
    awaiting_parcel: 'Awaiting Parcel',
    parcel_received: 'Parcel Received',
    sorted: 'Sorted',
    assigned: 'Assigned',
    handed_to_driver: 'Handed to Driver',
    delivered: 'Delivered',
    returned_to_hub: 'Returned to Hub',
    held_for_client_instructions: 'Held for Instructions',
    redelivery_scheduled: 'Redelivery Scheduled',
    returned_to_client: 'Returned to Client'
  };
  return labels[status] || String(status || 'Awaiting Parcel').replaceAll('_', ' ');
}

function pickupStatusLabel(status) {
  const labels = {
    requested: 'Pickup Requested',
    assigned: 'Pickup Scheduled',
    picked_up: 'Picked Up',
    arrived_at_hub: 'Arrived at VirtuDrop Hub',
    cancelled: 'Pickup Cancelled'
  };
  return labels[status] || 'Pickup Requested';
}

function statusClass(status) {
  if (status === 'delivered') return 'delivered';
  if (status === 'out_for_delivery') return 'out';
  if (status === 'failed' || status === 'rescheduled') return 'failed';
  if (status === 'rejected' || status === 'cancelled') return 'failed';
  return 'picked-up';
}

function routeText(order) {
  return labelAddress(order);
}

function customerDisplayName(order) {
  return order.customer_name || 'Customer name pending';
}

function orderLocationSummary(order) {
  return labelAddress(order);
}

function trackingLink(order) {
  if (!order?.order_number || !order?.tracking_token) return '';
  const base = window.location.origin + window.location.pathname.replace(/dashboard\.html$/, 'track.html');
  return `${base}?order=${encodeURIComponent(order.order_number)}&token=${encodeURIComponent(order.tracking_token)}`;
}

function mapsLink(order) {
  if (order?.maps_link) return order.maps_link;
  if (order?.latitude && order?.longitude) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(order.latitude + ',' + order.longitude)}`;
  }
  const addressLink = String(order?.delivery_address || '').match(/https?:\/\/\S+/i);
  if (addressLink) return addressLink[0];
  if (order?.delivery_address || order?.area_name) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(labelAddress(order) + ', Trinidad')}`;
  }
  return '';
}

function customerNotesParts(order) {
  const notes = String(order?.customer_notes || '');
  const packageMatch = notes.match(/^Package:\s*(.*)$/m);
  const packageText = packageMatch ? packageMatch[1].trim() : '';
  const extraNotes = notes
    .split('\n')
    .filter(line => !line.trim().toLowerCase().startsWith('package:'))
    .join('\n')
    .trim();
  return { packageText, extraNotes };
}

function detailItem(label, value, full = false) {
  const valueClass = label === 'Customer' ? 'order-detail-value business-customer-name' : 'order-detail-value';
  return `
    <div class="order-detail-item${full ? ' full' : ''}">
      <div class="order-detail-label">${escapeHtml(label)}</div>
      <div class="${valueClass}">${value || '—'}</div>
    </div>
  `;
}

// Small icon prefixes for the flat phone/address rows on the redesigned
// Order Details card -- stroke="currentColor" so they pick up whatever
// text color .order-detail-line-row sets (including the dark-mode variant).
const orderPhoneIconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>';
const orderPinIconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>';

// Shared by the Order Details item card and the Delivery Exceptions cards,
// so "what's in this order" is worked out the same way in both places.
function orderItemSummary(order) {
  const notes = customerNotesParts(order);
  const itemText = order.external_item_number || notes.packageText || 'Item details not entered';
  const qty = order.checked_in_parcel_count || order.pickup_parcel_count || 1;
  return { itemText, qty };
}

function orderItemsCardHtml(order) {
  const { itemText, qty } = orderItemSummary(order);
  return `
    <div class="order-items-section">
      <div class="order-items-heading">Items (1)</div>
      <div class="order-item-card">
        <div class="order-item-info">
          <div class="order-item-name">${escapeHtml(itemText)}</div>
          <div class="order-item-qty">Qty: ${escapeHtml(String(qty))}</div>
        </div>
        <div class="order-item-price">${escapeHtml(money(orderPackageAmount(order)))}</div>
      </div>
    </div>
  `;
}

function businessTrackingBubble(order) {
  const trackedStatuses = ['assigned', 'out_for_delivery', 'delivered', 'failed', 'rescheduled'];
  let step = 0;
  let label = 'Request Received';
  let message = 'The order is being prepared for delivery.';
  if (order.order_status === 'cancelled') {
    step = 0;
    label = 'Cancelled';
    message = order.rejection_reason ? `This order was cancelled: ${order.rejection_reason}` : 'This order was cancelled.';
  } else if (!trackedStatuses.includes(order.order_status) && order.parcel_status === 'awaiting_parcel') {
    label = 'Awaiting Parcel';
    message = 'VirtuDrop has not checked in the parcel yet.';
  } else if (!trackedStatuses.includes(order.order_status) && order.parcel_status === 'parcel_received') {
    label = 'Package Received';
    message = 'The parcel has been received and checked in.';
  } else if (order.redelivery_status === 'scheduled') {
    step = 1; label = 'Redelivery Scheduled'; message = 'VirtuDrop has scheduled another delivery attempt.';
  } else if (order.parcel_status === 'returned_to_hub') {
    step = 1; label = 'Returned to Hub'; message = 'The undelivered parcel is back at VirtuDrop and awaiting instructions.';
  } else if (order.parcel_status === 'held_for_client_instructions') {
    step = 1; label = order.return_to_client_status === 'ready' ? 'Return to Client Ready' : 'Held for Instructions';
    message = order.return_to_client_status === 'ready' ? 'The parcel is ready to be returned to the business client.' : 'VirtuDrop is holding the parcel while the next action is confirmed.';
  } else if (order.parcel_status === 'returned_to_client') {
    step = 3; label = 'Returned to Client'; message = 'The parcel was returned to the business client.';
  } else if (order.order_status === 'assigned') {
    step = 1; label = 'Driver Assigned'; message = 'A driver has been assigned to this delivery.';
  } else if (order.order_status === 'out_for_delivery') {
    step = 2; label = 'Out for Delivery'; message = 'The parcel is out for delivery.';
  } else if (order.order_status === 'delivered') {
    step = 3; label = 'Delivered'; message = 'The parcel was delivered successfully.';
  } else if (order.order_status === 'failed') {
    step = 3;
    label = deliveryOutcomeLabel(order);
    message = order.delivery_outcome === 'no_response'
      ? 'The driver could not reach the customer at the delivery location.'
      : order.delivery_outcome === 'refused'
        ? 'The customer refused to accept the parcel.'
        : 'The delivery attempt was unsuccessful.';
  } else if (order.order_status === 'rescheduled') {
    step = 3; label = deliveryOutcomeLabel(order); message = 'Admin is arranging the next delivery attempt.';
  }
  const labels = ['Received', 'Driver Assigned', 'Out for Delivery', 'Delivered'];
  const delivered = order.order_status === 'delivered';
  const steps = labels.map((stepLabel, index) => {
    const done = index < step || (delivered && index === 3);
    const current = index === step && !delivered;
    return `<div class="business-track-step"><div class="business-track-dot ${done ? 'done' : current ? 'current' : ''}">${done ? '✓' : index + 1}</div><div class="business-track-label ${done ? 'done' : current ? 'current' : ''}">${stepLabel}</div></div>`;
  }).join('');
  const width = Math.max(0, Math.min(step, 3)) / 3 * 75;
  // Flat style to match the redesigned Order Details card: a small status
  // dot + bold label (the status badge up in the header already covers the
  // pill treatment, so this isn't repeated here) and the timeline tucked
  // behind the same tap-to-expand toggle as before.
  return `
    <div class="order-detail-tracking">
      <div class="business-track-title">Tracking</div>
      <div class="order-track-status"><span class="order-track-dot"></span><span class="order-track-status-label">${escapeHtml(label)}</span></div>
      <div class="business-track-message">${escapeHtml(message)}</div>
      <details class="business-track-details">
        <summary>Tracking Timeline <span class="business-track-chevron">▾</span></summary>
        <div class="business-track-steps"><div class="business-track-fill" style="width:${width}%"></div>${steps}</div>
      </details>
    </div>`;
}


function firstName() {
  return profile?.first_name || business?.business_name?.split(/\s+/)[0] || currentUser?.email?.split('@')[0] || 'there';
}

function renderSidebarAccount() {
  const businessName = business?.business_name || 'Business Account';
  const initials = businessName
    .split(/\s+/)
    .map(part => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || 'VD';

  all('.user-name').forEach(node => { node.textContent = businessName; });
  all('.user-plan').forEach(node => { node.textContent = 'Business Account'; });
  all('.user-avatar').forEach(node => { node.textContent = initials; });
}

function setText(selector, value) {
  const target = el(selector);
  if (target) target.textContent = value;
}

function emptyRow(cols, message) {
  return `<tr><td colspan="${cols}" style="padding:1.2rem; color:#6a6a6a; text-align:center;">${escapeHtml(message)}</td></tr>`;
}

/*
 * Shared 3-dot action menu for an order (View Details / Edit Order / Print
 * Label / Cancel Order), used by both the compact mobile card and the
 * desktop table row so the two layouts never drift out of sync.
 */
function orderKebabMenu(order) {
  const editItem = canBusinessEditOrder(order)
    ? `<button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); openBusinessOrderEdit('${order.id}')">Edit Order</button>`
    : '';
  const cancelItem = canBusinessCancelOrder(order)
    ? `<button type="button" class="kebab-menu-item danger" onclick="event.stopPropagation(); closeOrderKebabMenus(); cancelBusinessOrder('${order.id}')">Cancel Order</button>`
    : '';
  return `
    <div class="order-kebab">
      <button type="button" class="order-kebab-btn" title="More actions" onclick="event.stopPropagation(); toggleOrderKebabMenu(this)">⋮</button>
      <div class="order-kebab-menu">
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); openOrderDetails('${order.id}')">View Details</button>
        ${editItem}
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); printDeliveryLabel('${order.id}')">Print Label</button>
        ${cancelItem}
      </div>
    </div>
  `;
}

window.toggleOrderKebabMenu = function(btn) {
  const menu = btn?.nextElementSibling;
  if (!menu) return;
  const wasOpen = menu.classList.contains('open');
  closeOrderKebabMenus();
  if (!wasOpen) menu.classList.add('open');
};

window.closeOrderKebabMenus = function() {
  all('.order-kebab-menu.open').forEach(menu => menu.classList.remove('open'));
};

/*
 * Jumps to the Orders page on a specific status tab (used by the Overview
 * shortcuts) instead of leaving whichever tab the person last had selected.
 */
// Overview attention box: open exactly the orders in the group that was clicked.
window.goToAttention = function(type) {
  el('#ordersFilterClear')?.click();
  window.goToOrdersTab(type === 'exceptions' ? 'exceptions' : 'active');
  ordersAttention = type === 'zone' || type === 'location' ? type : '';
  renderActive();
};

window.goToOrdersTab = function(tab) {
  ordersAttention = '';
  ordersTab = ['active', 'completed', 'exceptions', 'all'].includes(tab) ? tab : 'active';
  all('.orders-tab').forEach(button => button.classList.toggle('active', button.dataset.orderTab === ordersTab));
  renderActive();
};

// Overview "Recent Active Deliveries": go to the Active list and open the order.
window.openActiveDelivery = function(orderId) {
  window.switchPanel('active');
  window.goToOrdersTab('active');
  window.openOrderDetails(orderId);
};

/*
 * Same idea as goToOrdersTab, but for Order History's status tabs -- lets
 * the Overview "Delivered" stat jump straight to the Delivered filter
 * instead of just landing on History's default "All" view.
 */
window.goToHistoryTab = function(tab) {
  historyTab = ['all', 'delivered', 'returned', 'failed', 'cancelled'].includes(tab) ? tab : 'all';
  if (el('#historyStatusSelect')) el('#historyStatusSelect').value = historyTab;
  renderHistory();
};

document.addEventListener('click', () => window.closeOrderKebabMenus());

function orderTableRow(order) {
  return `
    <tr class="order-clickable" onclick="openOrderDetails('${order.id}')">
      <td><strong><button type="button" class="order-detail-link" onclick="event.stopPropagation(); openOrderDetails('${order.id}')">${escapeHtml(order.order_number)}</button></strong></td>
      <td><div class="business-customer-name">${escapeHtml(customerDisplayName(order))}</div><div class="business-order-location">${escapeHtml(orderLocationSummary(order))}</div></td>
      <td>${escapeHtml(paymentLabels[order.payment_type] || 'Delivery')}</td>
      <td>${orderAmountSummaryHtml(order, true)}</td>
      <td>${formatDate(order.created_at)}</td>
      <td><span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span></td>
      <td style="text-align:center;">${orderKebabMenu(order)}</td>
    </tr>
  `;
}

// Compact card used by both Active Orders and Order History -- one short
// icon-led line per fact (phone / address / item), matching the approved
// mock's density instead of the old large stacked card. Full detail --
// parcel tracking state, pickup status, customer-pays/business-pays
// breakdown and so on -- is one tap away in the Order Details modal, so
// nothing here is lost, just moved off the summary card.
function orderCard(order) {
  const { itemText, qty } = orderItemSummary(order);
  return `
    <div class="order-card order-clickable" onclick="openOrderDetails('${order.id}')">
      <div class="order-card-head">
        <span class="order-card-num">${escapeHtml(order.order_number)}</span>
        <div class="order-card-head-right">
          <span class="order-card-date">${formatDateTime(order.created_at)}</span>
          ${orderKebabMenu(order)}
        </div>
      </div>
      <div class="order-card-name-row">
        <span class="order-card-name">${escapeHtml(customerDisplayName(order))}</span>
        <span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span>
      </div>
      <div class="order-card-line">${escapeHtml(order.customer_phone ? formatPhone(order.customer_phone) : '—')}</div>
      <div class="order-card-line">${escapeHtml(orderLocationSummary(order))}</div>
      <div class="order-card-line">${escapeHtml(itemText)}${qty > 1 ? ` x ${qty}` : ''}</div>
      <div class="order-card-footer">
        <span class="order-card-cost">${escapeHtml(money(orderAmountSummary(order).total))}</span>
        <span class="order-card-chevron">›</span>
      </div>
    </div>
  `;
}

window.openOrderDetails = function(orderId) {
  const order = orders.find(item => item.id === orderId);
  const modal = el('#orderDetailModal');
  const content = el('#orderDetailContent');
  if (!order || !modal || !content) return;

  const map = mapsLink(order);
  const payment = paymentLabels[order.payment_type] || order.payment_type || 'Delivery';
  const status = deliveryOutcomeLabel(order);
  const { extraNotes } = customerNotesParts(order);
  const pickupOn = Boolean(order.pickup_required);

  // Everything that isn't core to the at-a-glance card (notes and pickup
  // details -- both things the business can always get to again via Edit
  // Order) is tucked behind a "More Details" toggle instead of taking up
  // room on the main card. Anything the business can't fix themselves
  // (tracking/redelivery status) stays directly on the card instead, via
  // businessTrackingBubble() below.
  const moreDetailsRows = [];
  if (extraNotes) moreDetailsRows.push(detailItem('Notes', escapeHtml(extraNotes).replaceAll('\n', '<br>'), true));
  if (pickupOn) {
    moreDetailsRows.push(detailItem('Pickup Contact', escapeHtml(order.pickup_contact_name || '—')));
    moreDetailsRows.push(detailItem('Pickup Phone', escapeHtml(order.pickup_contact_phone ? formatPhone(order.pickup_contact_phone) : '—')));
    moreDetailsRows.push(detailItem('Pickup Location', escapeHtml([order.pickup_street_name, order.pickup_area_name].filter(Boolean).join(', ') || 'Not set')));
    if (order.pickup_window) moreDetailsRows.push(detailItem('Pickup Window', escapeHtml(order.pickup_window)));
    if (order.pickup_instructions) moreDetailsRows.push(detailItem('Pickup Instructions', escapeHtml(order.pickup_instructions), true));
  }

  // Two columns: Edit Order above Cancel Order, Print Label above Generate Invoice.
  // A column with no buttons is left out, so the other one fills the row.
  const leftButtons = [
    canBusinessEditOrder(order) ? `<button type="button" class="btn btn-primary" onclick="openBusinessOrderEdit('${order.id}')">Edit Order</button>` : '',
    canBusinessCancelOrder(order) ? `<button type="button" class="btn btn-danger" onclick="cancelBusinessOrder('${order.id}')">Cancel Order</button>` : ''
  ].join('');
  const rightButtons = [
    `<button type="button" class="btn btn-outline" onclick="printDeliveryLabel('${order.id}')">Print Label</button>`,
    // Invoices are switched on for YD Harvest first.
    isYdHarvestIdentity(business) ? `<button type="button" class="btn btn-outline" id="generateInvoiceBtn" onclick="generateInvoice('${order.id}')">Generate Invoice</button>` : ''
  ].join('');

  content.innerHTML = `
    <div class="order-detail-head2">
      <div style="min-width:0;">
        <div class="order-detail-name-row">
          <span class="order-detail-name">${escapeHtml(order.customer_name || 'Customer')}</span>
          <span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(status)}</span>
        </div>
        <div class="order-detail-ordernum2">${escapeHtml(order.order_number)} · ${escapeHtml(formatDate(order.created_at))}</div>
      </div>
      <button type="button" class="order-detail-close" onclick="closeOrderDetails()" aria-label="Close">&times;</button>
    </div>
    <hr class="order-detail-divider">
    <div class="order-detail-line-row">${orderPhoneIconSvg}<span>${order.customer_phone ? escapeHtml(formatPhone(order.customer_phone)) : '—'}</span></div>
    <div class="order-detail-line-row">${orderPinIconSvg}${map
      ? `<a class="order-detail-link" id="orderDetailAddress" data-order-id="${order.id}" style="flex:1; min-width:0; text-align:left; text-decoration:underline;" href="${escapeHtml(map)}" target="_blank" rel="noopener">${escapeHtml(labelAddress(order))}</a>`
      : `<span>${escapeHtml(labelAddress(order))}</span>`}</div>
    <hr class="order-detail-divider">
    ${orderItemsCardHtml(order)}
    ${orderDetailAmountFlatHtml(order)}
    <div class="order-detail-twocol">
      <div><div class="order-detail-label">Payment Type</div><div class="order-detail-value">${escapeHtml(payment)}</div></div>
      ${order.delivery_fee_payer ? `<div><div class="order-detail-label">Delivery Paid By</div><div class="order-detail-value">${escapeHtml(order.delivery_fee_payer === 'client' ? 'Business client' : 'Customer')}</div></div>` : ''}
    </div>
    ${businessTrackingBubble(order)}
    ${moreDetailsRows.length ? `
      <details class="business-track-details order-more-details">
        <summary>More Details <span class="business-track-chevron">▾</span></summary>
        <div class="order-detail-grid" style="margin-top:0.75rem;">${moreDetailsRows.join('')}</div>
      </details>
    ` : ''}
    <div class="order-detail-actions order-action-grid">
      ${leftButtons ? `<div class="order-action-col">${leftButtons}</div>` : ''}
      <div class="order-action-col">${rightButtons}</div>
    </div>
  `;

  modal.classList.add('active');

  lookUpPinnedAddress(order).then(found => {
    const addressLink = el('#orderDetailAddress');
    if (found && addressLink?.dataset.orderId === orderId) addressLink.textContent = labelAddress(order);
  });
};

function canBusinessEditOrder(order) {
  return order
    && !['delivered', 'cancelled', 'rejected'].includes(order.order_status)
    && !['handed_to_driver', 'returned_to_client'].includes(order.parcel_status);
}

function canBusinessCancelOrder(order) {
  return order
    && !['delivered', 'cancelled', 'rejected'].includes(order.order_status)
    && !['handed_to_driver', 'delivered', 'returned_to_client'].includes(order.parcel_status);
}

function businessPaymentOption(order) {
  if (order.payment_arrangement === 'cod_client_pays_delivery') return 'cod-client-delivery';
  if (order.payment_arrangement === 'client_pays_delivery' || order.payment_type === 'prepaid') return 'all-online';
  if (order.payment_arrangement === 'delivery_only_customer_pays' || order.payment_type === 'delivery_only') return 'pkg-online';
  return 'cod';
}

function businessEditPayloadFromForm(orderId) {
  const order = orders.find(item => item.id === orderId) || {};
  const paymentOption = el('#editPaymentType')?.value || businessPaymentOption(order);
  const clientPaysDelivery = paymentOption === 'all-online' || paymentOption === 'cod-client-delivery';
  const packageValue = (paymentOption === 'cod' || paymentOption === 'cod-client-delivery')
    ? Number(el('#editPackageValue')?.value || 0)
    : 0;
  const arrangementMap = {
    cod: 'cod_customer_pays',
    'cod-client-delivery': 'cod_client_pays_delivery',
    'pkg-online': 'delivery_only_customer_pays',
    'all-online': 'client_pays_delivery'
  };

  // Address: whichever of the two tabs is showing wins, same rule the New
  // Order form uses -- a Maps Link clears the manual street/area and vice
  // versa, so the order never ends up with a stale link AND a stale address.
  const manualTabActive = el('#edit-loc-manual')?.style.display !== 'none';
  const mapsLinkValue = el('#editMapsLink')?.value.trim() || '';
  const mapsLinkChanged = mapsLinkValue !== (order.maps_link || '');

  const notes = customerNotesParts(order);
  const itemText = editItemsDescriptionText() || order.external_item_number || notes.packageText || '';
  const extraNotes = el('#editCustomerNotes')?.value.trim() || '';
  const customerNotes = [
    `Package: ${itemText}`,
    extraNotes
  ].filter(Boolean).join('\n');

  const pickupRequired = el('#editPickupRequired')?.value === 'yes';
  const pickupParcelCount = pickupRequired ? Math.max(Number(el('#editPickupParcelCount')?.value || 1), 1) : null;
  const pickupMapsLinkValue = el('#editPickupMapsLink')?.value.trim() || '';
  const pickupHasGps = Boolean(el('#editPickupLatitude')?.value && el('#editPickupLongitude')?.value);

  return {
    customer_name: el('#editCustomerName')?.value.trim() || '',
    // Normalised to 868-xxx-xxxx when it parses as a valid number (same
    // rule the display uses), so saving an edit also cleans up any older
    // order whose phone number wasn't stored in that format.
    customer_phone: formatPhone(el('#editCustomerPhone')?.value.trim() || ''),
    house_number: manualTabActive ? (el('#editHouseNumber')?.value.trim() || null) : null,
    street_name: manualTabActive ? (el('#editStreetName')?.value.trim() || null) : null,
    area_name: manualTabActive ? (el('#editAreaName')?.value.trim() || null) : null,
    maps_link: manualTabActive ? null : (mapsLinkValue || null),
    latitude: manualTabActive ? null : (mapsLinkChanged ? null : (order.latitude ?? null)),
    longitude: manualTabActive ? null : (mapsLinkChanged ? null : (order.longitude ?? null)),
    payment_type: paymentMap[paymentOption] || order.payment_type || '',
    payment_arrangement: arrangementMap[paymentOption] || order.payment_arrangement || '',
    delivery_fee_payer: clientPaysDelivery ? 'client' : 'customer',
    client_fee_settlement: clientPaysDelivery ? (el('#editClientFeeSettlement')?.value || null) : null,
    external_item_number: itemText || null,
    package_value: packageValue,
    estimated_fee: el('#editEstimatedFee')?.value || order.estimated_fee || null,
    pricing_rate_band: order.pricing_rate_band || null,
    quote_status: (el('#editEstimatedFee')?.value || order.estimated_fee) ? 'not_required' : 'required',
    pickup_required: pickupRequired,
    pickup_parcel_count: pickupParcelCount,
    pickup_fee_settlement: pickupRequired ? (el('#editPickupFeeSettlement')?.value || null) : null,
    pickup_contact_name: pickupRequired ? (el('#editPickupContactName')?.value.trim() || null) : null,
    pickup_contact_phone: pickupRequired ? (formatPhone(el('#editPickupContactPhone')?.value.trim() || '') || null) : null,
    pickup_business_name: pickupRequired ? (el('#editPickupBusinessName')?.value.trim() || null) : null,
    pickup_street_name: pickupRequired ? (el('#editPickupStreetName')?.value.trim() || null) : null,
    pickup_area_name: pickupRequired ? (el('#editPickupAreaName')?.value.trim() || null) : null,
    pickup_maps_link: pickupRequired ? (pickupMapsLinkValue || null) : null,
    pickup_latitude: pickupRequired && pickupHasGps ? Number(el('#editPickupLatitude')?.value) : null,
    pickup_longitude: pickupRequired && pickupHasGps ? Number(el('#editPickupLongitude')?.value) : null,
    pickup_window: pickupRequired ? (el('#editPickupWindow')?.value.trim() || null) : null,
    pickup_instructions: pickupRequired ? (el('#editPickupInstructions')?.value.trim() || null) : null,
    customer_notes: customerNotes
  };
}

// context: { paymentOption, manualTabActive } -- passed in by
// saveBusinessOrderEdit since both are read off the live form, same as
// validateOrderForm's "raw" argument for the New Order form.
function validateBusinessEditPayload(payload, context) {
  const paymentOption = context?.paymentOption || '';
  if ((payload.customer_name || '').length < 2) return 'Enter the customer name.';
  if (String(payload.customer_phone || '').replace(/\D/g, '').length < 7) return 'Enter a valid customer phone number.';
  if (!paymentOption) return 'Select the payment type.';
  if ((paymentOption === 'cod' || paymentOption === 'cod-client-delivery') && Number(payload.package_value || 0) <= 0) return 'Enter the COD package amount.';
  if ((paymentOption === 'all-online' || paymentOption === 'cod-client-delivery') && !payload.client_fee_settlement) return 'Choose whether the delivery fee will be deducted from remittance or paid separately.';

  if (context?.manualTabActive) {
    const addressError = validateManualAddress(payload.street_name, payload.area_name);
    if (addressError) return addressError;
  } else if (!payload.maps_link) {
    return 'Paste a Google Maps link, or switch to Enter Address.';
  }

  const packageLine = String(payload.customer_notes || '').match(/^Package:\s*(.*)$/m)?.[1] || '';
  if (packageLine.trim().length < 2) return 'Enter the package description.';
  const extraNotes = String(payload.customer_notes || '')
    .split('\n')
    .filter(line => !line.trim().toLowerCase().startsWith('package:'))
    .join('\n')
    .trim();
  if (extraNotes.length > 500) return 'Keep notes under 500 characters.';

  if (payload.pickup_required) {
    if (String(payload.pickup_contact_name || '').trim().length < 2) return 'Enter the pickup contact name.';
    if (String(payload.pickup_contact_phone || '').replace(/\D/g, '').length < 7) return 'Enter a valid pickup contact number.';
    const hasPickupManual = Boolean(payload.pickup_street_name && payload.pickup_area_name);
    const hasPickupPin = Boolean(payload.pickup_maps_link || (payload.pickup_latitude && payload.pickup_longitude));
    if (!hasPickupManual && !hasPickupPin) return 'Enter pickup street and area, paste a pickup Google Maps link, or use current location for pickup.';
    if (hasPickupManual) {
      const pickupLocationError = validatePickupLocation(payload.pickup_street_name, payload.pickup_area_name);
      if (pickupLocationError) return pickupLocationError;
    }
    if (String(payload.pickup_window || '').trim().length < 3) return 'Enter the available pickup window.';
    if (!Number.isInteger(payload.pickup_parcel_count) || payload.pickup_parcel_count < 1) return 'Enter a valid number of parcels for pickup.';
    if (payload.pickup_parcel_count < 5 && !payload.pickup_fee_settlement) return 'Choose how the pickup fee will be paid.';
  }

  return '';
}

window.openBusinessOrderEdit = function(orderId) {
  const order = orders.find(item => item.id === orderId);
  const modal = el('#orderDetailModal');
  const content = el('#orderDetailContent');
  if (!order || !modal || !content) return;
  if (!canBusinessEditOrder(order)) {
    window.vdNotify('Order Cannot Be Edited', 'Contact VirtuDrop to amend this order because it is already in driver handover or completed.', 'warning');
    return;
  }
  const notes = customerNotesParts(order);
  // Best-effort only: a submitted order's items are stored as one text
  // line, not a linked list of catalog items, so this restores whatever
  // segments match an active catalog item's name and keeps the rest as
  // editable "Other Items" rather than losing them.
  seedEditItemsFromText(notes.packageText || order.external_item_number || '');
  const paymentOption = businessPaymentOption(order);
  // Which address tab opens first: follow whichever the order actually
  // has on file today (a Maps Link, or a manual street/area), defaulting
  // to Maps Link to match the New Order form when neither is set yet.
  const shareActive = Boolean(order.maps_link) || !(order.street_name || order.area_name);
  const pickupOn = Boolean(order.pickup_required);
  const pickupParcelCount = Number(order.pickup_parcel_count || 1);
  const pickupFeeSettlementVisible = pickupOn && pickupParcelCount < 5;
  const tabBtnStyle = 'flex:1; padding:0.6rem 1rem; border-radius:8px; border:none; font-family:\'Inter\',sans-serif; font-size:0.85rem; font-weight:600; cursor:pointer; transition:all 0.25s;';

  content.innerHTML = `
    <div class="order-detail-head2">
      <div style="flex:1; min-width:0;">
        <div class="order-detail-ordernum2">${escapeHtml(order.order_number)}</div>
        <input class="order-detail-title-input" id="editCustomerName" value="${escapeHtml(order.customer_name || '')}" placeholder="Customer name" aria-label="Customer name">
        <input class="order-detail-phone-input" id="editCustomerPhone" type="tel" inputmode="tel" placeholder="Customer phone" aria-label="Customer phone" value="${escapeHtml(formatPhone(order.customer_phone || ''))}">
        <div class="order-detail-sub">Everything you entered when you placed this order can be changed here.</div>
      </div>
      <div style="display:flex; align-items:flex-start; gap:0.5rem; flex-shrink:0;">
        <span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(statusLabel(order.order_status))}</span>
        <button type="button" class="order-detail-close" onclick="openOrderDetails('${order.id}')" aria-label="Cancel editing">&times;</button>
      </div>
    </div>
    <hr class="order-detail-divider">

    <div class="order-detail-label" style="margin:0.9rem 0 0.5rem;">Customer Delivery Location</div>
    <div style="display:flex; gap:0; background:#F1F7F3; border-radius:10px; padding:4px; margin-bottom:0.75rem;">
      <button type="button" class="edit-loc-tab" onclick="editSwitchLocTab('share', this)" style="${tabBtnStyle} background:${shareActive ? '#122C2A' : 'transparent'}; color:${shareActive ? '#ffffff' : '#4a4a4a'};">Maps Link</button>
      <button type="button" class="edit-loc-tab" onclick="editSwitchLocTab('manual', this)" style="${tabBtnStyle} background:${shareActive ? 'transparent' : '#122C2A'}; color:${shareActive ? '#4a4a4a' : '#ffffff'};">Enter Address</button>
    </div>
    <div id="edit-loc-share" class="edit-loc-panel" style="display:${shareActive ? 'block' : 'none'}; margin-bottom:0.9rem;">
      <input class="input" type="url" id="editMapsLink" placeholder="Paste a maps.app.goo.gl or Google Maps link" value="${escapeHtml(order.maps_link || '')}">
    </div>
    <div id="edit-loc-manual" class="edit-loc-panel" style="display:${shareActive ? 'none' : 'block'}; margin-bottom:0.9rem;">
      <div style="display:grid; grid-template-columns:1fr 2fr; gap:0.8rem; margin-bottom:0.8rem;">
        <div>
          <label style="font-size:0.85rem; font-weight:600; color:#1a1a1a; margin-bottom:0.3rem; display:block;">House / Apt #</label>
          <input class="input" id="editHouseNumber" value="${escapeHtml(order.house_number || '')}">
        </div>
        <div>
          <label style="font-size:0.85rem; font-weight:600; color:#1a1a1a; margin-bottom:0.3rem; display:block;">Street Name <span style="color:#e05555;">*</span></label>
          <input class="input" id="editStreetName" value="${escapeHtml(order.street_name || '')}">
        </div>
      </div>
      <div>
        <label style="font-size:0.85rem; font-weight:600; color:#1a1a1a; margin-bottom:0.3rem; display:block;">Area <span style="color:#e05555;">*</span></label>
        <input class="input" id="editAreaName" value="${escapeHtml(order.area_name || '')}">
      </div>
    </div>

    <div class="order-detail-grid">
      <div class="order-detail-item full">
        <div class="order-detail-label">Items</div>
        <div style="padding:1rem; background:#f8fbfa; border:1px solid #dcecea; border-radius:10px;">
          <div class="catalog-search-wrap" style="margin-bottom:0.85rem;">
            <input class="input" id="editCatalogSearch" type="text" placeholder="Search active catalog items" oninput="renderEditCatalogSelector()" />
            <button type="button" class="catalog-search-clear" aria-label="Clear search" onclick="clearEditCatalogSearchText()">&times;</button>
          </div>
          <div id="editCatalogSelector" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:0.65rem;"></div>
          <div id="editCatalogSelected" style="margin-top:0.9rem; display:flex; flex-direction:column; gap:0.55rem;"></div>
          <div style="margin-top:1rem; padding-top:0.9rem; border-top:1px solid #dcecea;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem; gap:0.5rem; flex-wrap:wrap;">
              <span style="font-size:0.82rem; font-weight:700; color:#122C2A;">Other Items <span style="font-weight:400; color:#9aa6a4;">(not in the catalog)</span></span>
              <button type="button" class="btn btn-ghost" style="padding:0.4rem 0.7rem; font-size:0.78rem;" onclick="addEditCustomItem()">+ Add Item</button>
            </div>
            <div id="editCustomItemsList" style="display:flex; flex-direction:column; gap:0.5rem;"></div>
          </div>
          <div id="editCatalogTotal" style="margin-top:0.9rem; font-size:0.9rem; font-weight:700; color:#122C2A;"></div>
        </div>
      </div>
      <label class="order-detail-item full"><div class="order-detail-label">Notes</div><textarea class="input" id="editCustomerNotes" maxlength="500" placeholder="Delivery instructions, fragile items, alternate contact, or other customer notes">${escapeHtml(notes.extraNotes || '')}</textarea></label>
    </div>

    <div class="order-detail-label" style="margin:0.9rem 0 0.5rem;">Payment Information</div>
    <div class="order-detail-grid">
      <label class="order-detail-item" id="editPackageValueWrap"><div class="order-detail-label">Package Amount</div><input class="input" id="editPackageValue" type="number" min="0" step="0.01" oninput="syncBusinessEditSummary()" value="${Number(order.package_value || order.cod_amount || 0).toFixed(2)}"></label>
      <label class="order-detail-item"><div class="order-detail-label">Delivery Cost</div><input class="input" id="editEstimatedFee" type="number" min="0" step="0.01" oninput="syncBusinessEditSummary()" value="${order.estimated_fee ?? order.delivery_fee ?? ''}"></label>
      <label class="order-detail-item"><div class="order-detail-label">Payment Type</div><select class="input" id="editPaymentType" onchange="syncBusinessEditPayment()"><option value="cod" ${paymentOption === 'cod' ? 'selected' : ''}>Customer pays package + delivery</option><option value="cod-client-delivery" ${paymentOption === 'cod-client-delivery' ? 'selected' : ''}>Customer pays package, business pays delivery</option><option value="pkg-online" ${paymentOption === 'pkg-online' ? 'selected' : ''}>Customer pays delivery only</option><option value="all-online" ${paymentOption === 'all-online' ? 'selected' : ''}>Business pays delivery</option></select></label>
      <label class="order-detail-item" id="editClientFeeWrap" style="display:none;"><div class="order-detail-label">How Will The Business Pay Delivery?</div><select class="input" id="editClientFeeSettlement" onchange="syncBusinessEditSummary()"><option value="" ${!order.client_fee_settlement ? 'selected' : ''}>— Select —</option><option value="deduct_from_remittance" ${order.client_fee_settlement === 'deduct_from_remittance' ? 'selected' : ''}>Deduct from remittance</option><option value="pay_separately" ${order.client_fee_settlement === 'pay_separately' ? 'selected' : ''}>Pay separately</option></select></label>
    </div>

    <div class="order-detail-label" style="margin:0.9rem 0 0.5rem;">Pickup Required From Business</div>
    <select class="input" id="editPickupRequired" style="max-width:220px; margin-bottom:0.9rem;" onchange="syncBusinessEditPickup()">
      <option value="no" ${!pickupOn ? 'selected' : ''}>No</option>
      <option value="yes" ${pickupOn ? 'selected' : ''}>Yes</option>
    </select>

    <div id="editPickupWrap" style="display:${pickupOn ? '' : 'none'};">
      <div class="order-detail-grid">
        <label class="order-detail-item"><div class="order-detail-label">Pickup Contact</div><input class="input" id="editPickupContactName" value="${escapeHtml(order.pickup_contact_name || '')}"></label>
        <label class="order-detail-item"><div class="order-detail-label">Pickup Phone</div><input class="input" id="editPickupContactPhone" type="tel" value="${escapeHtml(order.pickup_contact_phone ? formatPhone(order.pickup_contact_phone) : '')}"></label>
        <label class="order-detail-item full"><div class="order-detail-label">Business Name <span style="font-weight:400; text-transform:none; color:#aaa;">(optional)</span></div><input class="input" id="editPickupBusinessName" value="${escapeHtml(order.pickup_business_name || '')}"></label>
        <label class="order-detail-item"><div class="order-detail-label">Pickup Street Name</div><input class="input" id="editPickupStreetName" value="${escapeHtml(order.pickup_street_name || '')}"></label>
        <label class="order-detail-item"><div class="order-detail-label">Pickup Area</div><input class="input" id="editPickupAreaName" value="${escapeHtml(order.pickup_area_name || '')}"></label>
        <label class="order-detail-item full"><div class="order-detail-label">Pickup Google Maps Link <span style="font-weight:400; text-transform:none; color:#aaa;">(optional)</span></div><input class="input" id="editPickupMapsLink" type="url" value="${escapeHtml(order.pickup_maps_link || '')}"></label>
        <div class="order-detail-item full">
          <button type="button" class="btn btn-ghost" style="width:100%; justify-content:center;" onclick="useEditPickupCurrentLocation()">Use Current Location for Pickup</button>
          <div id="editPickupGpsResult" style="display:none; margin-top:0.6rem; padding:0.7rem 0.9rem; background:#E8F3EC; border-radius:8px; font-size:0.84rem; color:#122C2A;"></div>
          <input type="hidden" id="editPickupLatitude" value="${order.pickup_latitude ?? ''}">
          <input type="hidden" id="editPickupLongitude" value="${order.pickup_longitude ?? ''}">
        </div>
        <label class="order-detail-item"><div class="order-detail-label">Available Pickup Window</div><input class="input" id="editPickupWindow" value="${escapeHtml(order.pickup_window || '')}"></label>
        <label class="order-detail-item"><div class="order-detail-label">Number of Parcels</div><input class="input" id="editPickupParcelCount" type="number" min="1" step="1" value="${pickupParcelCount}" oninput="syncEditPickupFeeVisibility(); syncBusinessEditSummary();"></label>
        <label class="order-detail-item" id="editPickupFeeSettlementWrap" style="display:${pickupFeeSettlementVisible ? '' : 'none'};"><div class="order-detail-label">How Will The Pickup Fee Be Paid?</div><select class="input" id="editPickupFeeSettlement" onchange="syncBusinessEditSummary()"><option value="pay_separately" ${(order.pickup_fee_settlement || 'pay_separately') === 'pay_separately' ? 'selected' : ''}>Pay separately</option><option value="deduct_from_remittance" ${order.pickup_fee_settlement === 'deduct_from_remittance' ? 'selected' : ''}>Deduct from remittance</option></select></label>
        <label class="order-detail-item full"><div class="order-detail-label">Pickup Instructions <span style="font-weight:400; text-transform:none; color:#aaa;">(optional)</span></div><textarea class="input" id="editPickupInstructions">${escapeHtml(order.pickup_instructions || '')}</textarea></label>
      </div>
    </div>

    <div class="order-detail-item full" id="editMoneySummary"></div>

    <div class="order-detail-actions">
      <button type="button" class="btn btn-primary" onclick="saveBusinessOrderEdit('${order.id}')">Save Changes</button>
      <button type="button" class="btn btn-ghost" onclick="openOrderDetails('${order.id}')">Cancel</button>
    </div>
  `;
  modal.classList.add('active');
  syncBusinessEditPayment();
  syncEditPickupFeeVisibility();
  renderEditCatalogSelector();
  syncBusinessEditSummary();
};

// Scoped clone of switchLocTab (New Order form) for the Edit Order form --
// deliberately separate classes/ids (.edit-loc-tab/.edit-loc-panel/
// #edit-loc-*) so toggling one form's address tabs never touches the
// other's, even though both can exist in the DOM structure at once.
window.editSwitchLocTab = function(tab, btn) {
  all('.edit-loc-panel').forEach(panel => { panel.style.display = 'none'; });
  all('.edit-loc-tab').forEach(button => {
    button.style.background = 'transparent';
    button.style.color = '#4a4a4a';
  });
  const panel = el('#edit-loc-' + tab);
  if (panel) panel.style.display = 'block';
  if (btn) {
    btn.style.background = '#122C2A';
    btn.style.color = '#ffffff';
  }
};

window.syncBusinessEditPayment = function() {
  const option = el('#editPaymentType')?.value || '';
  const pkgWrap = el('#editPackageValueWrap');
  if (pkgWrap) pkgWrap.style.display = (option === 'cod' || option === 'cod-client-delivery') ? '' : 'none';
  if (el('#editClientFeeWrap')) el('#editClientFeeWrap').style.display = option === 'all-online' || option === 'cod-client-delivery' ? '' : 'none';
  syncBusinessEditSummary();
};

window.syncBusinessEditPickup = function() {
  const enabled = el('#editPickupRequired')?.value === 'yes';
  if (el('#editPickupWrap')) el('#editPickupWrap').style.display = enabled ? '' : 'none';
  syncEditPickupFeeVisibility();
  syncBusinessEditSummary();
};

// Pickup is free at 5+ parcels, same threshold the server applies -- hide
// the "how will the pickup fee be paid" field once it no longer applies,
// matching the New Order form's #pickupFeeSettlementBlock behaviour.
window.syncEditPickupFeeVisibility = function() {
  const enabled = el('#editPickupRequired')?.value === 'yes';
  const count = Number(el('#editPickupParcelCount')?.value || 1);
  if (el('#editPickupFeeSettlementWrap')) el('#editPickupFeeSettlementWrap').style.display = (enabled && count < 5) ? '' : 'none';
};

// A light live preview of what's being saved. The pickup fee itself is
// worked out server-side from the pickup area (standard/extended/remote
// pricing bands looked up in the database), not a flat number this form
// can safely predict, so this shows a plain-English note for that instead
// of a dollar figure that could be wrong for an extended or remote area --
// the real number shows up on the order as soon as it's saved.
window.syncBusinessEditSummary = function() {
  const box = el('#editMoneySummary');
  if (!box) return;
  const paymentOption = el('#editPaymentType')?.value || '';
  const packageValue = (paymentOption === 'cod' || paymentOption === 'cod-client-delivery') ? Number(el('#editPackageValue')?.value || 0) : 0;
  const deliveryFeeRaw = el('#editEstimatedFee')?.value;
  const deliveryFee = deliveryFeeRaw !== '' && deliveryFeeRaw !== undefined ? Number(deliveryFeeRaw) : null;
  const pickupEnabled = el('#editPickupRequired')?.value === 'yes';
  const rows = [];
  if (packageValue > 0) rows.push(`<div style="display:flex; justify-content:space-between; gap:0.5rem; padding:0.15rem 0;"><span>Package value</span><strong>${money(packageValue)}</strong></div>`);
  rows.push(`<div style="display:flex; justify-content:space-between; gap:0.5rem; padding:0.15rem 0;"><span>Delivery cost</span><strong>${deliveryFee === null ? 'Not set' : money(deliveryFee)}</strong></div>`);
  if (pickupEnabled) {
    rows.push(`<div style="margin-top:0.4rem; font-size:0.78rem; color:#6a6a6a; line-height:1.5;">Pickup fee is worked out from your pickup area once you save (usually TTD $20, more for an extended zone, and VirtuDrop will confirm pricing first for a remote area) — it'll show on the order right after saving.</div>`);
  }
  box.innerHTML = `<div class="order-detail-label" style="margin-bottom:0.4rem;">What This Adds Up To</div>${rows.join('')}`;
};

window.saveBusinessOrderEdit = async function(orderId) {
  const paymentOption = el('#editPaymentType')?.value || '';
  const manualTabActive = el('#edit-loc-manual')?.style.display !== 'none';
  const payload = businessEditPayloadFromForm(orderId);
  const issue = validateBusinessEditPayload(payload, { paymentOption, manualTabActive });
  if (issue) return window.vdNotify('Order Not Updated', issue, 'warning');
  try {
    const { error } = await supabase.rpc('business_update_order_request', {
      p_order_id: orderId,
      p_request_data: payload
    });
    if (error) throw error;
    await loadBusinessData();
    openOrderDetails(orderId);
    if (window.vdNotify) {
      window.vdNotify('Order Updated', 'The order changes were saved.', 'success');
    }
  } catch (error) {
    window.vdNotify('Order Not Updated', error.message || 'Could not update this order.', 'error');
  }
};

// Customer phone to WhatsApp format (Trinidad and Tobago: 1868 + 7 digits). Empty if not usable.
function whatsappNumberFor(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 7) digits = '1868' + digits;
  else if (digits.length === 10 && digits.startsWith('868')) digits = '1' + digits;
  return digits.length === 11 && digits.startsWith('1868') ? digits : '';
}

// Message that opens in the customer's WhatsApp chat after an invoice is generated.
function invoiceWhatsAppMessage(order, invoiceNumber) {
  const firstName = String(order.customer_name || 'there').trim().split(/\s+/)[0] || 'there';
  const packageText = order.external_item_number || customerNotesParts(order).packageText || 'Your order';
  const link = trackingLink(order);
  return [
    `Hi ${firstName}, thank you for your order with ${business?.business_name || 'YD Harvest'}.`,
    `Please see the attached invoice (${invoiceNumber}) for your order.`,
    '',
    `Customer: ${order.customer_name || firstName}`,
    `Package: ${packageText}`,
    `Delivery price: ${money(orderDeliveryCost(order))}`,
    `Order number: ${order.order_number}`,
    `Tracking number: ${order.order_number}`,
    link ? `Track your delivery: ${link}` : ''
  ].filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== '')).join('\n');
}

// Invoices (YD Harvest first): the number comes from the database, the PDF is
// drawn in the browser from the order. The same order always gets the same number.
window.generateInvoice = async function(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order) return window.vdNotify('Invoice Not Created', 'Order not found.', 'error');
  if (!isYdHarvestIdentity(business)) return window.vdNotify('Invoice Not Created', 'Invoices are not switched on for this business yet.', 'warning');

  // Open the WhatsApp tab straight away (inside the tap) so phone browsers do not block it
  // later, once the invoice has been made.
  const waNumber = whatsappNumberFor(order.customer_phone);
  let waWindow = null;
  if (waNumber) {
    try { waWindow = window.open('', '_blank'); } catch (_) { waWindow = null; }
  }

  const button = el('#generateInvoiceBtn');
  const buttonText = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Making invoice...'; }

  try {
    const { data, error } = await supabase.rpc('business_get_or_create_invoice', { p_order_id: order.id });
    if (error) throw error;

    const { buildInvoiceLines, makeInvoicePdf } = await import('./client-invoice.js?v=20261209-1');
    const amounts = orderAmountSummary(order);
    const paid = order.order_status === 'delivered'
      || ['collected_by_driver', 'reconciled', 'received_by_virtudrop'].includes(order.payment_status);

    const lines = buildInvoiceLines({
      itemText: order.external_item_number || customerNotesParts(order).packageText,
      packageValue: orderPackageAmount(order),
      // Delivery shows as "Delivery" only when the customer is the one paying for it.
      transport: order.delivery_fee_payer === 'client' ? 0 : orderDeliveryCost(order),
      catalog: catalogItems.map(item => ({ name: item.item_name, cost: item.item_cost }))
    });

    const invoice = {
      invoiceNumber: data?.invoice_number,
      invoiceDate: new Date(data?.issued_at || Date.now()),
      customerName: order.customer_name || '',
      reference: order.order_number,
      lines,
      amountDue: paid ? 0 : amounts.customerPays
    };
    const doc = await makeInvoicePdf(invoice);
    const safeName = String(order.customer_name || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim();
    doc.save(`Invoice ${invoice.invoiceNumber} - ${safeName}.pdf`);
    const waUrl = waNumber ? `https://wa.me/${waNumber}?text=${encodeURIComponent(invoiceWhatsAppMessage(order, invoice.invoiceNumber))}` : '';
    if (waUrl) {
      if (waWindow && !waWindow.closed) waWindow.location.href = waUrl;
      else window.location.href = waUrl;
      window.vdNotify('Invoice Ready', `Invoice ${invoice.invoiceNumber} was saved as a PDF. WhatsApp is opening with the message to the customer. Attach the PDF in the chat before you send.`, 'success');
    } else {
      window.vdNotify('Invoice Ready', `Invoice ${invoice.invoiceNumber} was saved as a PDF. This order has no valid customer phone number, so WhatsApp was not opened.`, 'warning');
    }
  } catch (error) {
    if (waWindow && !waWindow.closed) waWindow.close();
    console.error('Invoice failed:', error);
    window.vdNotify('Invoice Not Created', error?.message || 'The invoice could not be made. Please try again.', 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = buttonText; }
  }
};

window.cancelBusinessOrder = async function(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order) return window.vdNotify('Order Not Cancelled', 'Order not found.', 'error');
  if (!canBusinessCancelOrder(order)) {
    window.vdNotify('Order Not Cancelled', 'This order can no longer be cancelled from the business dashboard. Contact VirtuDrop.', 'warning');
    return;
  }
  const confirmed = window.confirm(`Cancel order ${order.order_number}? This will remove it from active delivery work.`);
  if (!confirmed) return;
  const reason = window.prompt('Reason for cancellation', 'Cancelled by business client');
  if (reason === null) return;
  try {
    const { error } = await supabase.rpc('business_cancel_order', {
      p_order_id: orderId,
      p_reason: reason.trim() || 'Cancelled by business client'
    });
    if (error) throw error;
    await loadBusinessData();
    openOrderDetails(orderId);
    window.vdNotify('Order Cancelled', 'The order was cancelled and removed from active delivery work.', 'success');
  } catch (error) {
    window.vdNotify('Order Not Cancelled', error.message || 'Could not cancel this order.', 'error');
  }
};

window.syncBusinessRedeliverySettlement = function() {
  const wrap = el('#businessRedeliverySettlementWrap');
  if (wrap) wrap.style.display = el('#businessRedeliveryPayer')?.value === 'client' ? '' : 'none';
};

window.saveBusinessRedeliveryPayment = async function(orderId) {
  const payer = el('#businessRedeliveryPayer')?.value || '';
  const settlement = payer === 'client' ? el('#businessRedeliverySettlement')?.value || '' : null;
  try {
    const { error } = await supabase.rpc('business_set_redelivery_payment', {
      p_order_id: orderId,
      p_payer: payer,
      p_settlement: settlement
    });
    if (error) throw error;
    await loadBusinessData();
    openOrderDetails(orderId);
    if (typeof showToast === 'function') showToast('Redelivery payment choice saved.');
  } catch (error) {
    window.vdNotify('Payment Choice Not Saved', error.message || 'Could not save the redelivery payment choice.', 'error');
  }
};

window.closeOrderDetails = function() {
  el('#orderDetailModal')?.classList.remove('active');
};

// Settlement Details modal -- opened from the COD Records > Settlements
// table (clicking a batch's customer name/row). Shows the batch totals,
// the office's own note on the remittance, and each linked order with its
// own customer notes, since one settlement can cover more than one order.
window.openSettlementDetails = function(batchId) {
  const record = allClientRemittanceRecords().find(item => item.id === batchId);
  const modal = el('#settlementDetailModal');
  const content = el('#settlementDetailContent');
  if (!record || !modal || !content) return;

  const linkedOrders = (record.order_ids || [])
    .map(id => orders.find(order => order.id === id))
    .filter(Boolean);
  const customerNames = customerNamesForOrderIds(record.order_ids);
  const methodLabel = String(record.method || '').replaceAll('_', ' ');

  const linkedOrdersHtml = linkedOrders.length ? linkedOrders.map(order => {
    const { extraNotes } = customerNotesParts(order);
    return `
      <div class="order-detail-item full" style="margin-bottom:0.6rem;">
        <div class="order-detail-label">${escapeHtml(order.order_number)} — ${escapeHtml(order.customer_name || 'Customer')}</div>
        <div class="order-detail-value">${orderDetailAmountRowsHtml(order)}</div>
        ${extraNotes ? `<div class="order-detail-value" style="margin-top:0.4rem;"><strong>Notes:</strong> ${escapeHtml(extraNotes).replaceAll('\n', '<br>')}</div>` : ''}
      </div>
    `;
  }).join('') : '<p style="color:#9a9a9a;">No orders are linked to this settlement yet.</p>';

  content.innerHTML = `
    <div class="order-detail-head">
      <div>
        <div class="order-detail-title">${escapeHtml(customerNames || 'Settlement')}</div>
        <div class="order-detail-ordernum">${escapeHtml(record.batch_number || 'Remittance')}</div>
        <div class="order-detail-sub">${escapeHtml(formatDate(record.paid_at || record.created_at))}</div>
      </div>
      <span style="padding:0.3rem 0.8rem; background:#d4edda; color:#155724; border-radius:20px; font-size:0.78rem; font-weight:700;">${escapeHtml(record.status || 'paid')}</span>
    </div>
    <div class="order-detail-grid">
      ${detailItem('Gross Amount', money(record.gross_amount ?? record.amount))}
      ${detailItem('Deductions', money(record.deductions_amount))}
      ${detailItem('Net Paid', money(record.net_amount ?? record.amount))}
      ${detailItem('Method', escapeHtml(methodLabel))}
      ${detailItem('Reference', escapeHtml(record.reference || '—'))}
      ${record.notes ? detailItem('Settlement Notes', escapeHtml(record.notes).replaceAll('\n', '<br>'), true) : ''}
    </div>
    <div class="card-title" style="margin-top:1.2rem;">Linked Orders</div>
    ${linkedOrdersHtml}
  `;

  modal.classList.add('active');
};

window.closeSettlementDetails = function() {
  el('#settlementDetailModal')?.classList.remove('active');
};

let overviewPeriod = 'month';

function overviewPeriodStart(period) {
  const now = new Date();
  if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === '30d') return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  if (period === 'year') return new Date(now.getFullYear(), 0, 1);
  return null;
}

const overviewPeriodLabels = { month: 'this month', '30d': 'in the last 30 days', year: 'this year', all: 'all time' };

function renderOverview() {
  const start = overviewPeriodStart(overviewPeriod);
  const periodLabel = overviewPeriodLabels[overviewPeriod] || 'this month';
  const periodOrders = orders.filter(order => !start || new Date(order.created_at || 0) >= start);
  const deliveredAll = orders.filter(order => order.order_status === 'delivered');
  const active = orders.filter(order => activeStatuses.includes(order.order_status));
  const deliveredInPeriod = periodOrders.filter(order => order.order_status === 'delivered');

  /*
   * Needs-attention buckets are kept mutually exclusive (highest priority
   * first) so the banner's breakdown numbers always add up to its total.
   */
  const attnExceptions = orders.filter(order => orderAttentionType(order) === 'exceptions');
  const attnZone = orders.filter(order => orderAttentionType(order) === 'zone');
  const attnLocation = orders.filter(order => orderAttentionType(order) === 'location');
  const attnTotal = attnExceptions.length + attnZone.length + attnLocation.length;

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const heading = el('#panel-overview .section-heading');
  if (heading?.childNodes?.[0]) heading.childNodes[0].nodeValue = `${greeting}, ${firstName()}! `;
  setText('#panel-overview .section-sub', `Here's what's happening with your deliveries.`);

  const outForDelivery = orders.filter(order => order.order_status === 'out_for_delivery');
  setText('#ovTotal', orders.length);
  setText('#ovTotalNote', `${periodOrders.length} created ${periodLabel}`);
  setText('#ovOut', outForDelivery.length);
  setText('#ovOutNote', `${active.length} active in total`);
  setText('#ovDelivered', deliveredAll.length);
  setText('#ovDeliveredNote', `${deliveredInPeriod.length} completed ${periodLabel}`);
  setText('#ovAttn', attnTotal);
  const attnType = attnExceptions.length ? 'exceptions' : attnZone.length ? 'zone' : 'location';
  const attnCard = el('#ovAttnCard');
  if (attnCard) attnCard.dataset.attn = attnType;
  const attnViewAll = el('#ovAttnViewAll');
  if (attnViewAll) attnViewAll.dataset.attn = attnType;

  const attnBadge = el('#ovAttnBadge');
  if (attnBadge) {
    attnBadge.textContent = attnTotal;
    attnBadge.style.display = attnTotal > 0 ? 'inline-block' : 'none';
  }
  const attnIssue = order => {
    const type = orderAttentionType(order);
    if (type === 'zone') return 'Pending Zone';
    if (type === 'location') return 'Needs Location';
    return statusLabel(order.order_status);
  };
  const attnOrders = [...attnExceptions, ...attnZone, ...attnLocation];
  const attnList = el('#ovAttnList');
  if (attnList) {
    attnList.innerHTML = attnOrders.length
      ? `<table class="ov-table"><thead><tr><th>Order #</th><th>Customer</th><th>Issue</th><th></th></tr></thead><tbody>${
          attnOrders.slice(0, 3).map(order => `
            <tr class="ov-click" onclick="openActiveDelivery('${order.id}')">
              <td class="ov-num">${escapeHtml(order.order_number)}</td>
              <td>${escapeHtml(customerDisplayName(order))}</td>
              <td><span class="ov-pill">${escapeHtml(attnIssue(order))}</span></td>
              <td style="text-align:right;"><button type="button" class="ov-act" onclick="event.stopPropagation(); openActiveDelivery('${order.id}')">View</button></td>
            </tr>`).join('')
        }</tbody></table>`
      : '<p class="ov-empty">Nothing needs your attention right now.</p>';
  }

  const recent = [...orders]
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, 3);
  const recentList = el('#ovRecentList');
  if (recentList) {
    recentList.innerHTML = recent.length
      ? `<table class="ov-table"><thead><tr><th>Order #</th><th>Customer</th><th class="ov-hide-sm">Amount</th><th>Status</th></tr></thead><tbody>${
          recent.map(order => `
            <tr class="ov-click" onclick="openOrderDetails('${order.id}')">
              <td class="ov-num">${escapeHtml(order.order_number)}</td>
              <td>${escapeHtml(customerDisplayName(order))}</td>
              <td class="ov-hide-sm">${money(orderPackageAmount(order))}</td>
              <td><span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(statusLabel(order.order_status))}</span></td>
            </tr>`).join('')
        }</tbody></table>`
      : '<p class="ov-empty">No orders yet.</p>';
  }

  // COD summary: same status rules as the COD Records page.
  const codAll = codOrders();
  const codSum = keys => codAll
    .filter(order => keys.includes(codOrderStatusKey(order)))
    .reduce((sum, order) => sum + collectionAmount(order), 0);
  setText('#ovCodActive', money(codSum(['pending'])));
  setText('#ovCodCollected', money(codSum(['awaiting', 'reconciled', 'disputed'])));
  setText('#ovCodRemitted', money(codSum(['remitted'])));
}
let ordersPage = 1;
let ordersLastKey = '';
window.goToOrdersPage = function(page) { ordersPage = page; renderActive(); };

function renderActive() {
  const activeCount = orders.filter(order => activeStatuses.includes(order.order_status)).length;
  const completedCount = orders.filter(order => order.order_status === 'delivered').length;
  const exceptionsCount = baseExceptionOrders().length;

  setText('#ordersTabCountActive', activeCount > 9 ? '9+' : activeCount);
  setText('#ordersTabCountCompleted', completedCount > 99 ? '99+' : completedCount);
  setText('#ordersTabCountExceptions', exceptionsCount > 9 ? '9+' : exceptionsCount);

  if (!zonesForOrdersFilter) {
    ensureZonesForOrdersFilter().then(() => {
      populateOrdersZoneFilter();
      renderActive();
    });
  }

  // Exceptions tab: show the exceptions list (search, reason, redeliver) instead of the orders table.
  const showExceptions = ordersTab === 'exceptions';
  const exView = el('#ordersExceptionsView');
  if (exView) exView.style.display = showExceptions ? '' : 'none';
  ['#ordersListCard'].forEach(selector => {
    const node = el(selector);
    if (node) node.style.display = showExceptions ? 'none' : '';
  });
  if (showExceptions) {
    setText('#panel-active .section-sub', exceptionsCount + ' exception order' + (exceptionsCount === 1 ? '' : 's') + '.');
    renderFailed();
    const badgeEx = el('[data-panel="active"] .nav-badge');
    if (badgeEx) { badgeEx.textContent = activeCount > 9 ? '9+' : activeCount; badgeEx.style.display = activeCount > 0 ? 'flex' : 'none'; }
    return;
  }

  const filtered = filteredOrdersForOrdersPanel();
  const filtersActive = Boolean(ordersSearchText || ordersFilterStatus || ordersFilterZone || ordersFilterDate || ordersFilterPayment);
  const tabNoun = { active: 'active order', completed: 'completed order', exceptions: 'exception order', all: 'order' }[ordersTab] || 'order';
  const attentionNote = { zone: ' waiting for a zone', location: ' needing a location' }[ordersAttention];
  setText('#panel-active .section-sub', `${filtered.length} ${tabNoun}${filtered.length === 1 ? '' : 's'}${attentionNote ? `${attentionNote}. Press Clear to see all` : filtersActive ? ' matching your filters' : ''}.`);

  const emptyMessage = filtersActive ? 'No orders match your current filters.' : `No ${ordersTab === 'all' ? '' : ordersTab + ' '}orders yet.`;
  const ordersKey = [ordersTab, ordersSearchText, ordersFilterStatus, ordersFilterZone, ordersFilterDate, ordersFilterPayment, ordersAttention].join('|');
  if (ordersKey !== ordersLastKey) { ordersLastKey = ordersKey; ordersPage = 1; }
  const ordersSize = window.innerWidth <= 768 ? listPageSize(500, 54) : listPageSize(450);
  const ordersPages = Math.max(1, Math.ceil(filtered.length / ordersSize));
  ordersPage = Math.min(Math.max(ordersPage, 1), ordersPages);
  const ordersSlice = filtered.slice((ordersPage - 1) * ordersSize, ordersPage * ordersSize);
  const ordersList = el('#ordersList');
  if (ordersList) {
    ordersList.innerHTML = ordersSlice.length
      ? `<table class="ov-table"><thead><tr><th>Order #</th><th>Customer</th><th class="ex-hide-sm">Amount</th><th class="ex-hide-sm">Date</th><th>Status</th><th></th></tr></thead><tbody>${
          ordersSlice.map(order => `
            <tr class="ov-click" onclick="openOrderDetails('${order.id}')">
              <td class="ov-num">${escapeHtml(order.order_number)}</td>
              <td>${escapeHtml(customerDisplayName(order))}<div class="ex-sub">${money(orderAmountSummary(order).total)} · ${formatDate(order.created_at)}</div></td>
              <td class="ex-hide-sm">${money(orderAmountSummary(order).total)}</td>
              <td class="ex-hide-sm">${formatDate(order.created_at)}</td>
              <td><span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span></td>
              <td style="text-align:right; white-space:nowrap;"><button type="button" class="ov-view" onclick="event.stopPropagation(); openOrderDetails('${order.id}')">View</button></td>
            </tr>`).join('')
        }</tbody></table>`
      : `<p class="ov-empty">${escapeHtml(emptyMessage)}</p>`;
  }
  const ordersPager = el('#ordersPager');
  if (ordersPager) ordersPager.innerHTML = listPagerHtml(ordersPage, ordersPages, filtered.length, ordersSize, 'goToOrdersPage');
  const badge = el('[data-panel="active"] .nav-badge');
  if (badge) {
    badge.textContent = activeCount > 9 ? '9+' : activeCount;
    badge.style.display = activeCount > 0 ? 'flex' : 'none';
  }
}

// Everything the top summary cards count by -- date range and search --
// but NOT which status tab is selected, since the cards show every status's
// own count side by side regardless of which tab you're sitting on.
function dateSearchFilteredHistoryOrders() {
  const query = historySearchText.trim().toLowerCase();
  return baseHistoryOrders().filter(order => {
    if (!orderMatchesDateRange(order, historyFilterDateFrom, historyFilterDateTo)) return false;
    if (!orderMatchesSearch(order, query)) return false;
    return true;
  });
}

function renderHistory() {
  // The summary cards at the top reflect whatever date range/search is
  // currently applied (so they stay in sync with the table below them),
  // while still counting every status rather than just the active tab.
  const summaryScope = dateSearchFilteredHistoryOrders();
  const deliveredCount = summaryScope.filter(order => order.order_status === 'delivered').length;
  const returnedCount = summaryScope.filter(order => isReturnedOrder(order)).length;
  const failedCount = summaryScope.filter(order => failedStatuses.includes(order.order_status) && !isReturnedOrder(order)).length;
  const cancelledCount = summaryScope.filter(order => ['cancelled', 'rejected'].includes(order.order_status) && !isReturnedOrder(order)).length;

  setText('#historySummaryTotal', summaryScope.length);
  setText('#historySummaryDelivered', deliveredCount);
  setText('#historySummaryFailed', failedCount);
  setText('#historySummaryReturned', returnedCount);
  setText('#historySummaryCancelled', cancelledCount);

  const filtered = filteredHistoryOrders();
  const filtersActive = Boolean(historySearchText || historyFilterDateFrom || historyFilterDateTo || historyTab !== 'all');
  const emptyMessage = filtersActive ? 'No orders match your current filters.' : 'No completed or past deliveries yet.';

  const historyKey = [historyTab, historySearchText, historyFilterDateFrom, historyFilterDateTo].join('|');
  if (historyKey !== historyLastKey) { historyLastKey = historyKey; historyPage = 1; }
  const historySize = window.innerWidth <= 768 ? listPageSize(430, 54) : listPageSize(385);
  const historyPages = Math.max(1, Math.ceil(filtered.length / historySize));
  historyPage = Math.min(Math.max(historyPage, 1), historyPages);
  const visible = filtered.slice((historyPage - 1) * historySize, historyPage * historySize);

  const historyList = el('#historyList');
  if (historyList) {
    historyList.innerHTML = visible.length
      ? `<table class="ov-table"><thead><tr><th>Order #</th><th>Customer</th><th class="ex-hide-sm">Items</th><th class="ex-hide-sm">COD (TTD)</th><th>Status</th><th class="ex-hide-sm">Delivered</th><th style="text-align:right;">Actions</th></tr></thead><tbody>${
          visible.map(order => {
            const qty = orderItemSummary(order).qty;
            const deliveredOn = order.order_status === 'delivered' ? formatDate(order.delivery_proof_confirmed_at || order.updated_at) : '—';
            return `
            <tr class="ov-click" onclick="openOrderDetails('${order.id}')">
              <td class="ov-num">${escapeHtml(order.order_number)}</td>
              <td>${escapeHtml(customerDisplayName(order))}<div class="ex-sub">${qty} item${qty === 1 ? '' : 's'} · COD ${money(collectionAmount(order))}${order.order_status === 'delivered' ? ' · Delivered ' + deliveredOn : ''}</div></td>
              <td class="ex-hide-sm">${qty} item${qty === 1 ? '' : 's'}</td>
              <td class="ex-hide-sm">${money(collectionAmount(order))}</td>
              <td><span class="status-badge ${statusClass(order.order_status)}">${escapeHtml(deliveryOutcomeLabel(order))}</span></td>
              <td class="ex-hide-sm">${deliveredOn}</td>
              <td style="text-align:right;"><button type="button" class="ov-eye" aria-label="View order" onclick="event.stopPropagation(); openOrderDetails('${order.id}')"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"></path><circle cx="12" cy="12" r="3"></circle></svg></button></td>
            </tr>`;
          }).join('')
        }</tbody></table>`
      : `<p class="ov-empty">${escapeHtml(emptyMessage)}</p>`;
  }
  const historyPager = el('#historyPager');
  if (historyPager) historyPager.innerHTML = listPagerHtml(historyPage, historyPages, filtered.length, historySize, 'goToHistoryPage');
}

let historyPage = 1;
let historyLastKey = '';
window.goToHistoryPage = function(page) { historyPage = page; renderHistory(); };

function allClientRemittanceRecords() {
  return remittanceRecords.filter(record => record.business_client_id === business?.id && record.status !== 'void');
}

// Resolves a remittance batch's linked order ids back to the customer
// name(s) on those orders, for display in the Settlements table -- falls
// back to '' (caller shows the order numbers instead) when the orders
// aren't loaded or the batch has none linked yet.
function customerNamesForOrderIds(orderIds) {
  const ids = Array.isArray(orderIds) ? orderIds : [];
  const names = [...new Set(ids
    .map(id => orders.find(order => order.id === id)?.customer_name)
    .filter(Boolean))];
  return names.join(', ');
}

// Shared by the Remittance page and COD Records > Settlements -- one row
// builder for VirtuDrop's remittance-batch ledger, not two copies of it.
function remittanceTableRowsHtml(records) {
  return records.length ? records.map(record => {
    const orderNumbers = (record.order_numbers || []).length ? record.order_numbers.join(', ') : '';
    const customerNames = customerNamesForOrderIds(record.order_ids);
    return `
    <tr class="order-clickable" onclick="openSettlementDetails('${record.id}')">
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5;">${formatDate(record.paid_at || record.created_at)}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; font-family:'Courier New',monospace;">${escapeHtml(record.batch_number || 'Remittance')}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5;">
        <span class="business-customer-name">${escapeHtml(customerNames || 'Linked orders')}</span>
        ${orderNumbers ? `<div style="font-size:0.78rem; color:#9a9a9a; font-family:'Courier New',monospace;">${escapeHtml(orderNumbers)}</div>` : ''}
      </td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; text-align:right;">${money(record.gross_amount ?? record.amount)}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; text-align:right; color:#e07a3a;">${money(record.deductions_amount)}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; text-align:right; font-weight:700; color:#1F8F52;">${money(record.net_amount ?? record.amount)}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5;"><span style="padding:0.25rem 0.7rem; background:#E8F3EC; color:#1F8F52; border-radius:10px; font-size:0.78rem; font-weight:700;">${escapeHtml(String(record.method || '').replaceAll('_', ' '))}</span></td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; font-size:0.85rem; color:#6a6a6a;">${escapeHtml(record.reference || '—')}</td>
      <td style="padding:0.9rem 1rem; border-bottom:1px solid #f5f5f5; text-align:center;"><span style="padding:0.3rem 0.8rem; background:#d4edda; color:#155724; border-radius:20px; font-size:0.78rem; font-weight:700;">${escapeHtml(record.status || 'paid')}</span></td>
    </tr>
  `;
  }).join('') : emptyRow(9, 'No remittance records have been posted yet.');
}

// Mobile-card twin of the COD Collections table row above -- same fields,
// stacked instead of columned, reusing the .order-card markup/CSS that
// already backs Active/History/Delivery Exceptions on small screens.
function codCollectionCardHtml(order) {
  const packageAmount = orderPackageAmount(order);
  const deliveryFee = orderDeliveryCost(order);
  const collected = collectionAmount(order);
  const statusKey = codOrderStatusKey(order);
  return `
    <div class="order-card order-clickable" onclick="openOrderDetails('${order.id}')">
      <div class="order-card-head">
        <span class="order-card-num">${escapeHtml(order.order_number)}</span>
        <div class="order-card-head-right">
          <span class="order-card-date">${formatDate(order.created_at)}</span>
        </div>
      </div>
      <div class="order-card-name-row">
        <span class="order-card-name">${escapeHtml(order.customer_name)}</span>
        <span style="padding:0.3rem 0.8rem; background:#fff3cd; color:#856404; border-radius:20px; font-size:0.78rem; font-weight:700; flex-shrink:0;">${escapeHtml(codStatusLabels[statusKey])}</span>
      </div>
      <div class="order-card-line">Package ${money(packageAmount)} · Delivery Fee ${money(deliveryFee)}</div>
      <div class="order-card-footer">
        <span class="order-card-cost">Collected ${money(collected)}</span>
        <span class="order-card-chevron">›</span>
      </div>
    </div>
  `;
}

// Mobile-card twin of remittanceTableRowsHtml() above, for COD Records >
// Settlements on small screens.
function codSettlementCardHtml(record) {
  const orderNumbers = (record.order_numbers || []).length ? record.order_numbers.join(', ') : '';
  const customerNames = customerNamesForOrderIds(record.order_ids);
  return `
    <div class="order-card order-clickable" onclick="openSettlementDetails('${record.id}')">
      <div class="order-card-head">
        <span class="order-card-num">${escapeHtml(record.batch_number || 'Remittance')}</span>
        <div class="order-card-head-right">
          <span class="order-card-date">${formatDate(record.paid_at || record.created_at)}</span>
        </div>
      </div>
      <div class="order-card-name-row">
        <span class="order-card-name">${escapeHtml(customerNames || 'Linked orders')}</span>
        <span style="padding:0.25rem 0.7rem; background:#d4edda; color:#155724; border-radius:20px; font-size:0.78rem; font-weight:700; flex-shrink:0;">${escapeHtml(record.status || 'paid')}</span>
      </div>
      ${orderNumbers ? `<div class="order-card-line" style="font-family:'Courier New',monospace;">${escapeHtml(orderNumbers)}</div>` : ''}
      <div class="order-card-line">Gross ${money(record.gross_amount ?? record.amount)} · Deductions ${money(record.deductions_amount)}</div>
      <div class="order-card-footer">
        <span class="order-card-cost">Net Paid ${money(record.net_amount ?? record.amount)}</span>
        <span class="order-card-chevron">›</span>
      </div>
    </div>
  `;
}

// Donut chart for the COD Overview "Status Breakdown" card -- a stroke-based
// ring (one <circle> per slice, offset round the shared circumference) is
// all five slices need, no path/arc math required. Colors come from the
// validated categorical palette (--pie-slot-1..5, defined on .cod-breakdown-
// layout so the dark-mode step swaps with the rest of the theme). Hover
// shows a tooltip with the exact count and share; the legend beside it
// keeps every slice's identity visible without relying on color alone.
function renderCodStatusPieChart(counts, total) {
  const chartEl = el('#codStatusPieChart');
  const legendEl = el('#codStatusPieLegend');
  if (!chartEl || !legendEl) return;

  if (!total) {
    chartEl.innerHTML = '';
    legendEl.innerHTML = '';
    return;
  }

  const size = 150;
  const center = size / 2;
  const radius = 55;
  const strokeWidth = 28;
  const circumference = 2 * Math.PI * radius;

  let cumulative = 0;
  const slices = counts.map((item, index) => {
    const pct = item.count / total;
    const segmentLength = pct * circumference;
    const dashArray = `${segmentLength} ${circumference - segmentLength}`;
    const dashOffset = -cumulative;
    cumulative += segmentLength;
    return { ...item, pct, dashArray, dashOffset, colorVar: `var(--pie-slot-${index + 1})` };
  }).filter(slice => slice.count > 0);

  const slicesSvg = slices.map(slice => `
    <circle
      class="cod-pie-slice"
      cx="${center}" cy="${center}" r="${radius}"
      fill="none" stroke="${slice.colorVar}" stroke-width="${strokeWidth}"
      stroke-dasharray="${slice.dashArray}" stroke-dashoffset="${slice.dashOffset}"
      transform="rotate(-90 ${center} ${center})"
      onmousemove="showCodPieTooltip(event, '${escapeHtml(slice.label)}', ${slice.count}, ${Math.round(slice.pct * 100)})"
      onmouseleave="hideCodPieTooltip()"
    ><title>${escapeHtml(slice.label)}: ${slice.count} (${Math.round(slice.pct * 100)}%)</title></circle>
  `).join('');

  chartEl.innerHTML = `
    <svg viewBox="0 0 ${size} ${size}">${slicesSvg}</svg>
    <div class="cod-pie-center">
      <div class="cod-pie-center-value">${total}</div>
      <div class="cod-pie-center-label">Total</div>
    </div>
    <div class="cod-pie-tooltip" id="codPieTooltip"></div>
  `;

  legendEl.innerHTML = counts.filter(item => item.count > 0).map((item, index) => `
    <div class="cod-pie-legend-item">
      <span class="cod-pie-legend-swatch" style="background:var(--pie-slot-${counts.indexOf(item) + 1})"></span>
      <span>${escapeHtml(item.label)}</span>
      <span class="cod-pie-legend-count">${item.count}</span>
    </div>
  `).join('');
}

window.showCodPieTooltip = function(event, label, count, pct) {
  const tooltip = el('#codPieTooltip');
  const wrap = el('#codStatusPieChart');
  if (!tooltip || !wrap) return;
  const wrapRect = wrap.getBoundingClientRect();
  tooltip.textContent = `${label}: ${count} (${pct}%)`;
  tooltip.style.left = `${event.clientX - wrapRect.left}px`;
  tooltip.style.top = `${event.clientY - wrapRect.top}px`;
  tooltip.classList.add('show');
};

window.hideCodPieTooltip = function() {
  el('#codPieTooltip')?.classList.remove('show');
};

function renderCod() {
  const all = codOrders();
  const now = new Date();
  const monthOrders = all.filter(order => {
    const created = new Date(order.created_at || 0);
    return created.getFullYear() === now.getFullYear() && created.getMonth() === now.getMonth();
  });

  // Overview: at-a-glance totals + a funnel of where every COD order sits.
  const collectedThisMonth = monthOrders.reduce((sum, order) => sum + collectionAmount(order), 0);
  const pendingCollection = all
    .filter(order => codOrderStatusKey(order) === 'pending')
    .reduce((sum, order) => sum + collectionAmount(order), 0);
  const reconciled = all
    .filter(order => codOrderStatusKey(order) === 'reconciled')
    .reduce((sum, order) => sum + collectionAmount(order), 0);
  const remittedThisMonth = monthOrders
    .filter(order => codOrderStatusKey(order) === 'remitted')
    .reduce((sum, order) => sum + collectionAmount(order), 0);

  setText('#codOverviewCollected', money(collectedThisMonth));
  setText('#codOverviewPending', money(pendingCollection));
  setText('#codOverviewReconciled', money(reconciled));
  setText('#codOverviewRemitted', money(remittedThisMonth));

  const breakdownEl = el('#codStatusBreakdown');
  const breakdownKeys = ['pending', 'awaiting', 'reconciled', 'disputed', 'remitted'];
  const breakdownCounts = breakdownKeys.map(key => ({
    key,
    label: codStatusLabels[key],
    count: all.filter(order => codOrderStatusKey(order) === key).length
  }));
  if (breakdownEl) {
    breakdownEl.innerHTML = all.length ? breakdownCounts.map(({ label, count }) => `
        <div class="cod-status-row">
          <div class="cod-status-row-label">${label}</div>
          <div class="cod-status-row-count">${count}</div>
        </div>
      `).join('') : '<p style="color:#6a6a6a;">No COD or delivery-fee orders yet.</p>';
  }
  renderCodStatusPieChart(breakdownCounts, all.length);

  // Collections: the per-order list, filtered via filteredCodOrders().
  const filtered = filteredCodOrders();
  const filtersActive = Boolean(codSearchText || codFilterStatus || codFilterDate);
  const emptyMessage = filtersActive ? 'No orders match your current filters.' : 'No COD or delivery-fee collections yet.';
  const rows = filtered.map(order => {
    const packageAmount = orderPackageAmount(order);
    const deliveryFee = orderDeliveryCost(order);
    const collected = collectionAmount(order);
    const statusKey = codOrderStatusKey(order);
    return `
      <tr class="order-clickable" onclick="openOrderDetails('${order.id}')">
        <td style="padding:0.9rem 1rem; font-family:'Courier New',monospace; font-size:0.85rem; color:#1F8F52;">${escapeHtml(order.order_number)}</td>
        <td style="padding:0.9rem 1rem;"><span class="business-customer-name">${escapeHtml(order.customer_name)}</span></td>
        <td style="padding:0.9rem 1rem; text-align:right;">${money(packageAmount)}</td>
        <td style="padding:0.9rem 1rem; text-align:right;">${money(deliveryFee)}</td>
        <td style="padding:0.9rem 1rem; text-align:right; font-weight:700; color:#1F8F52;">${money(collected)}</td>
        <td style="padding:0.9rem 1rem;">${formatDate(order.created_at)}</td>
        <td style="padding:0.9rem 1rem; text-align:center;"><span style="padding:0.3rem 0.8rem; background:#fff3cd; color:#856404; border-radius:20px; font-size:0.78rem; font-weight:700;">${codStatusLabels[statusKey]}</span></td>
      </tr>
    `;
  });
  const tbody = el('#codPanelCollections table tbody');
  if (tbody) tbody.innerHTML = rows.length ? rows.join('') : emptyRow(7, emptyMessage);
  const collectionsCards = el('#codCollectionsCards');
  if (collectionsCards) collectionsCards.innerHTML = filtered.length ? filtered.map(codCollectionCardHtml).join('') : `<p style="color:#6a6a6a;">${escapeHtml(emptyMessage)}</p>`;

  // Settlements: a read-only second view onto the Remittance page's own
  // data (allClientRemittanceRecords / remittanceTableRowsHtml), so there's
  // one source of truth for remittance batches rather than a parallel copy.
  const settleRecords = allClientRemittanceRecords();
  const settleTotal = settleRecords.reduce((sum, record) => sum + remittanceNetAmount(record), 0);
  const settleOnline = settleRecords.filter(record => record.method === 'bank_transfer').reduce((sum, record) => sum + remittanceNetAmount(record), 0);
  const settleCash = settleRecords.filter(record => ['cash', 'office_cash_collection', 'next_pickup_cash'].includes(record.method)).reduce((sum, record) => sum + remittanceNetAmount(record), 0);
  setText('#codSettleTotal', money(settleTotal));
  setText('#codSettleOnline', money(settleOnline));
  setText('#codSettleCash', money(settleCash));
  const settleBody = el('#codSettlementsBody');
  if (settleBody) settleBody.innerHTML = remittanceTableRowsHtml(settleRecords);
  const settleCards = el('#codSettlementsCards');
  if (settleCards) settleCards.innerHTML = settleRecords.length ? settleRecords.map(codSettlementCardHtml).join('') : '<p style="color:#6a6a6a;">No remittance records have been posted yet.</p>';

  renderCodStatement();
}

function renderCodStatement() {
  const now = new Date();
  let start = null;
  let end = null;
  if (codStatementPeriod === 'month') {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
  } else if (codStatementPeriod === 'last_month') {
    start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    end = new Date(now.getFullYear(), now.getMonth(), 1);
  } else if (codStatementPeriod === 'year') {
    start = new Date(now.getFullYear(), 0, 1);
  } // 'all' -> no bounds

  const inPeriod = date => {
    if (start && date < start) return false;
    if (end && date >= end) return false;
    return true;
  };

  const periodOrders = codOrders().filter(order => inPeriod(new Date(order.created_at || 0)));
  const collected = periodOrders.reduce((sum, order) => sum + collectionAmount(order), 0);

  const remitted = allClientRemittanceRecords()
    .filter(record => inPeriod(new Date(record.paid_at || record.created_at || 0)))
    .reduce((sum, record) => sum + remittanceNetAmount(record), 0);

  // "Owed to you" uses clientPayout() (the business's actual payout share
  // of each order, same logic the real remittance run uses) rather than
  // Collected minus Remitted, so VirtuDrop's own delivery-fee cut inside
  // the gross collected amount is never counted as owed to the business.
  const owed = periodOrders
    .filter(order => order.remittance_status !== 'paid')
    .reduce((sum, order) => sum + clientPayout(order), 0);

  setText('#codStatementCollected', money(collected));
  setText('#codStatementRemitted', money(remitted));
  setText('#codStatementBalance', money(Math.max(owed, 0)));
}


// Redelivery requests (Delivery Exceptions). Rules mirror the database function
// business_request_redelivery: no fee for No Answer or Rescheduled; a failed attempt
// costs the confirmed delivery fee; cancelled, rejected, refused or delivered orders
// cannot be redelivered.
function canRequestRedelivery(order) {
  if (['delivered', 'cancelled', 'rejected'].includes(order.order_status) || order.delivery_outcome === 'refused') return false;
  if (!(['failed', 'rescheduled'].includes(order.order_status) || ['no_response', 'reschedule_requested'].includes(order.delivery_outcome))) return false;
  if (order.redelivery_status === 'scheduled') return false;
  return true;
}

function redeliveryFeeFor(order) {
  if (['no_response', 'reschedule_requested'].includes(order.delivery_outcome) || order.order_status === 'rescheduled') return 0;
  const fee = Number(order.delivery_fee ?? order.estimated_fee ?? 0);
  return Number.isFinite(fee) && fee > 0 ? fee : 0;
}

let redeliveryRequestOrderId = null;

window.openRedeliveryRequest = function(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order || !canRequestRedelivery(order)) return window.vdNotify('Redelivery', 'This order cannot be redelivered.', 'warning');
  redeliveryRequestOrderId = orderId;
  const fee = redeliveryFeeFor(order);
  setText('#rdOrderLine', `${order.order_number} · ${customerDisplayName(order)}`);
  const notice = el('#rdFeeNotice');
  if (notice) {
    notice.className = 'rd-notice ' + (fee > 0 ? 'fee' : 'nofee');
    notice.innerHTML = fee > 0
      ? `<strong>A redelivery fee of ${money(fee)} applies.</strong><br>This was a failed delivery attempt, so the delivery fee is charged again. Choose who pays it below.`
      : `<strong>No redelivery fee applies.</strong><br>${order.order_status === 'rescheduled' || order.delivery_outcome === 'reschedule_requested' ? 'This delivery was rescheduled.' : 'The customer did not answer.'}`;
  }
  el('#rdPayWrap').style.display = fee > 0 ? '' : 'none';
  if (el('#rdPayer')) el('#rdPayer').value = 'customer';
  if (el('#rdSettlement')) el('#rdSettlement').value = 'deduct_from_remittance';
  window.syncRedeliverySettlementChoice();
  if (el('#rdDate')) { el('#rdDate').value = ''; el('#rdDate').min = new Date().toISOString().slice(0, 10); }
  if (el('#rdNote')) el('#rdNote').value = '';
  el('#redeliveryRequestModal')?.classList.add('active');
};

window.closeRedeliveryRequest = function() {
  el('#redeliveryRequestModal')?.classList.remove('active');
  redeliveryRequestOrderId = null;
};

window.syncRedeliverySettlementChoice = function() {
  const wrap = el('#rdSettlementWrap');
  if (wrap) wrap.style.display = el('#rdPayer')?.value === 'client' ? '' : 'none';
};

window.submitRedeliveryRequest = async function() {
  const order = orders.find(item => item.id === redeliveryRequestOrderId);
  if (!order) return;
  const fee = redeliveryFeeFor(order);
  const payer = fee > 0 ? el('#rdPayer')?.value || '' : null;
  const settlement = fee > 0 && payer === 'client' ? el('#rdSettlement')?.value || '' : null;
  const button = el('#rdSubmit');
  if (button) { button.disabled = true; button.textContent = 'Sending...'; }
  try {
    const { error } = await supabase.rpc('business_request_redelivery', {
      p_order_id: order.id,
      p_preferred_date: el('#rdDate')?.value || null,
      p_note: el('#rdNote')?.value.trim() || null,
      p_payer: payer,
      p_settlement: settlement
    });
    if (error) throw error;
    window.closeRedeliveryRequest();
    await loadBusinessData();
    window.vdNotify('Redelivery Requested', fee > 0 ? `VirtuDrop will confirm the date. A fee of ${money(fee)} applies.` : 'VirtuDrop will confirm the date. No fee applies.', 'success');
  } catch (error) {
    window.vdNotify('Redelivery Not Requested', error.message || 'Could not request redelivery.', 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Request Redelivery'; }
  }
};

// How many list rows fit on screen without scrolling (list pages are paged, not scrolled).
function listPageSize(reservedPx, rowPx = 42, min = 3) {
  return Math.max(min, Math.floor((window.innerHeight - reservedPx) / rowPx));
}

// Shared pager: "Showing 1-5 of 12" plus Prev / numbers / Next. onPage is a window function name.
function listPagerHtml(page, pages, total, size, onPage) {
  if (total <= size) return total ? `<span>Showing ${total} of ${total}</span>` : '';
  const from = (page - 1) * size + 1;
  const to = Math.min(page * size, total);
  const nums = [];
  for (let n = 1; n <= pages; n++) {
    if (pages > 5 && n !== 1 && n !== pages && Math.abs(n - page) > 1) {
      if (nums[nums.length - 1] !== '…') nums.push('…');
      continue;
    }
    nums.push(n);
  }
  return `<span>Showing ${from}-${to} of ${total}</span><div class="pg-btns">`
    + `<button type="button" class="pg-btn" ${page <= 1 ? 'disabled' : ''} onclick="${onPage}(${page - 1})">&lsaquo;</button>`
    + nums.map(n => n === '…' ? '<span style="padding:0 0.2rem;">…</span>' : `<button type="button" class="pg-btn${n === page ? ' active' : ''}" onclick="${onPage}(${n})">${n}</button>`).join('')
    + `<button type="button" class="pg-btn" ${page >= pages ? 'disabled' : ''} onclick="${onPage}(${page + 1})">&rsaquo;</button></div>`;
}

let exceptionPage = 1;
let exceptionLastKey = '';
window.goToExceptionPage = function(page) {
  exceptionPage = page;
  renderFailed();
};

function renderFailed() {
  const base = baseExceptionOrders();
  const counts = { no_answer: 0, rescheduled: 0, cancelled: 0, address_issue: 0 };
  base.forEach(order => {
    const category = exceptionCategory(order);
    if (counts[category] !== undefined) counts[category] += 1;
  });
  setText('#exceptionTabCountAll', base.length);
  setText('#exceptionTabCountNoAnswer', counts.no_answer);
  setText('#exceptionTabCountRescheduled', counts.rescheduled);
  setText('#exceptionTabCountCancelled', counts.cancelled);
  setText('#exceptionTabCountAddressIssue', counts.address_issue);
  const reasonSelect = el('#exceptionReason');
  if (reasonSelect && reasonSelect.value !== exceptionTab) reasonSelect.value = exceptionTab;

  const filtered = filteredExceptionOrders();
  const key = [exceptionTab, exceptionSearchText, exceptionFilterDate].join('|');
  if (key !== exceptionLastKey) { exceptionLastKey = key; exceptionPage = 1; }
  const size = (window.innerWidth <= 768 ? listPageSize(485, 54) : listPageSize(440));
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  exceptionPage = Math.min(Math.max(exceptionPage, 1), pages);
  const slice = filtered.slice((exceptionPage - 1) * size, exceptionPage * size);

  const filtersActive = Boolean(exceptionSearchText || exceptionFilterDate || exceptionTab !== 'all');
  const emptyMessage = exceptionTab === 'address_issue'
    ? 'No address-issue exceptions yet.'
    : filtersActive ? 'No exceptions match your current filters.' : 'No delivery exceptions right now.';

  const list = el('#exceptionList');
  if (list) {
    list.innerHTML = slice.length
      ? `<table class="ov-table"><thead><tr><th>Order #</th><th>Customer</th><th class="ex-hide-sm">Reason</th><th class="ex-hide-sm">Date</th><th class="ex-hide-sm">What happens next</th><th></th></tr></thead><tbody>${
          slice.map(order => {
            const cat = exceptionCategory(order);
            const label = cat === 'other' ? deliveryOutcomeLabel(order) : exceptionCategoryLabels[cat];
            return `
            <tr class="ov-click" onclick="openOrderDetails('${order.id}')">
              <td class="ov-num">${escapeHtml(order.order_number)}</td>
              <td>${escapeHtml(customerDisplayName(order))}<div class="ex-pill-sm"><span class="ex-pill ${cat}">${escapeHtml(label)}</span></div><div class="ex-sub">${formatDate(order.updated_at || order.created_at)} · ${escapeHtml(exceptionNextStepsText(order))}</div></td>
              <td class="ex-hide-sm"><span class="ex-pill ${cat}">${escapeHtml(label)}</span></td>
              <td class="ex-hide-sm">${formatDate(order.updated_at || order.created_at)}</td>
              <td class="ex-hide-sm ex-next">${escapeHtml(exceptionNextStepsText(order))}</td>
              <td style="text-align:right; white-space:nowrap;">${order.redelivery_request_status === 'requested' ? '<span class="ex-requested">Requested</span> ' : canRequestRedelivery(order) ? `<button type="button" class="ov-redeliver" onclick="event.stopPropagation(); openRedeliveryRequest('${order.id}')">Redeliver</button> ` : ''}<button type="button" class="ov-view" onclick="event.stopPropagation(); openOrderDetails('${order.id}')">View</button></td>
            </tr>`;
          }).join('')
        }</tbody></table>`
      : `<p class="ov-empty">${escapeHtml(emptyMessage)}</p>`;
  }
  const pager = el('#exceptionPager');
  if (pager) pager.innerHTML = listPagerHtml(exceptionPage, pages, filtered.length, size, 'goToExceptionPage');
}
/*
 * Notifications page (#panel-notifications). Backed by the real
 * `notifications` table -- populated by database triggers on order and
 * delivery-link-draft updates, never by client-derived guesses. Every row
 * already carries a `type` of 'delivery' | 'exception' | 'payment' (set by
 * the trigger that inserted it), matching the three category tabs. The more
 * specific icon/title per notification is derived from that type plus a
 * keyword match on the message text, since the table doesn't carry a finer
 * subtype column and the message templates are fixed and distinct enough to
 * match reliably.
 */
function notifIconMeta(n) {
  const msg = n.message || '';
  if (n.type === 'payment') return { cls: 'payment', emoji: '$' };
  if (n.type === 'delivery') {
    if (msg.includes('shared their delivery location')) return { cls: 'location', emoji: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#122C2A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-7.58 7-12a7 7 0 1 0-14 0c0 4.42 7 12 7 12z"></path><circle cx="12" cy="9" r="2.3"></circle></svg>' };
    return { cls: 'delivery', emoji: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#122C2A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7h10l2 4v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7z"></path><path d="M9 7V5h6v2"></path><path d="M12 11v5"></path><path d="M10 13h4"></path></svg>' };
  }
  if (msg.startsWith('Attempted delivery')) return { cls: 'failed', emoji: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#122C2A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2 20h20L12 3z"></path><path d="M12 10v4"></path><circle cx="12" cy="17" r="0.6" fill="#122C2A" stroke="none"></circle></svg>' };
  if (msg.includes('rescheduled')) return { cls: 'rescheduled', emoji: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#122C2A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M3 10h18"></path><path d="M8 3v4"></path><path d="M16 3v4"></path></svg>' };
  if (msg.includes('returned to you')) return { cls: 'returned', emoji: '↩️' };
  if (msg.includes('cancelled')) return { cls: 'cancelled', emoji: '✕' };
  return { cls: 'delivery', emoji: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#122C2A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10a6 6 0 1 1 12 0c0 3.2 1 5 2 6H4c1-1 2-2.8 2-6z"></path><path d="M10 20a2 2 0 0 0 4 0"></path></svg>' };
}

function notifTitle(n) {
  const msg = n.message || '';
  if (n.type === 'payment') return 'COD Collected';
  if (n.type === 'delivery') {
    return msg.includes('shared their delivery location') ? 'Location Received' : 'Delivery Completed';
  }
  if (msg.startsWith('Attempted delivery')) return 'Failed Attempt';
  if (msg.includes('rescheduled')) return 'Delivery Rescheduled';
  if (msg.includes('returned to you')) return 'Returned to Sender';
  if (msg.includes('cancelled')) return 'Order Cancelled';
  return 'Update';
}

function notifCounts() {
  const counts = { all: notifications.length, delivery: 0, exception: 0, payment: 0 };
  notifications.forEach(n => { if (counts[n.type] !== undefined) counts[n.type] += 1; });
  return counts;
}

function filteredNotifications() {
  const search = notifSearchText.trim().toLowerCase();
  return notifications.filter(n => {
    if (notifTab !== 'all' && n.type !== notifTab) return false;
    if (search) {
      const haystack = (notifTitle(n) + ' ' + (n.message || '')).toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });
}

function notifGroupLabel(dateObj, todayKey, yesterdayKey) {
  const key = dateObj.toDateString();
  if (key === todayKey) return 'Today';
  if (key === yesterdayKey) return 'Yesterday';
  return dateObj.toLocaleDateString('en-TT', { weekday: 'long', month: 'short', day: 'numeric' });
}

function notifTimeOnly(value) {
  if (!value) return '';
  return new Date(value).toLocaleTimeString('en-TT', { hour: 'numeric', minute: '2-digit' });
}

function notifCardHtml(n) {
  const icon = notifIconMeta(n);
  const title = notifTitle(n);
  const unread = !n.read;
  return `
    <div class="notif-card${unread ? ' unread' : ''}" onclick="openNotification('${n.id}')">
      <div class="notif-icon ${icon.cls}">${icon.emoji}</div>
      <div class="notif-card-body">
        <div class="notif-card-top">
          <div class="notif-card-title">${escapeHtml(title)}</div>
          <div class="notif-card-time">${notifTimeOnly(n.created_at)}</div>
        </div>
        <div class="notif-card-message">${escapeHtml(n.message || '')}</div>
      </div>
      <button type="button" class="notif-card-dismiss" title="Clear this notification" onclick="event.stopPropagation(); clearNotification('${n.id}')">&times;</button>
      <div class="notif-card-chevron">›</div>
    </div>
  `;
}

function renderNotifications() {
  const counts = notifCounts();
  setText('#notifTabCountAll', counts.all);
  setText('#notifTabCountDelivery', counts.delivery);
  setText('#notifTabCountException', counts.exception);
  setText('#notifTabCountPayment', counts.payment);

  const unreadCount = notifications.filter(n => !n.read).length;
  setText('#notifSectionSub', notifications.length
    ? `${unreadCount} unread · ${notifications.length} total.`
    : 'No notifications yet.');

  const card = el('#notifListCard');
  if (!card) return;

  const filtered = filteredNotifications();
  const clearAllBtn = el('#notifClearAllBtn');
  if (clearAllBtn) {
    clearAllBtn.style.display = filtered.length ? '' : 'none';
    clearAllBtn.textContent = filtered.length === notifications.length ? 'Clear All' : `Clear ${filtered.length} Shown`;
  }
  if (!filtered.length) {
    card.innerHTML = `<p style="color:#6a6a6a;">${notifications.length ? 'No notifications match your current filters.' : "No notifications yet — you'll see updates here as your deliveries progress."}</p>`;
    return;
  }

  const todayKey = new Date().toDateString();
  const yesterdayKey = new Date(Date.now() - 86400000).toDateString();
  let html = '';
  let lastGroupLabel = null;
  filtered.forEach(n => {
    const groupLabel = notifGroupLabel(new Date(n.created_at), todayKey, yesterdayKey);
    if (groupLabel !== lastGroupLabel) {
      html += `<div class="notif-group-label">${escapeHtml(groupLabel)}</div>`;
      lastGroupLabel = groupLabel;
    }
    html += notifCardHtml(n);
  });
  card.innerHTML = html;
}

// Tapping a notification marks it read (if unread) and -- when it's tied to
// an order already loaded in this session -- opens that order's details, the
// same modal the Order History/Active pages use. The one notification type
// with no order_id (a customer sharing their delivery location against a
// pending delivery-link request) sends the business to the Delivery Link
// page instead, since that's where the underlying draft lives.
window.openNotification = async function(id) {
  const n = notifications.find(item => item.id === id);
  if (!n) return;
  if (!n.read) {
    n.read = true;
    renderNotifications();
    updateNotificationBadge();
    const { error } = await supabase.from('notifications').update({ read: true }).eq('id', id);
    if (error) console.warn('Could not mark notification read:', error);
  }
  if (n.order_id && orders.some(order => order.id === n.order_id)) {
    window.openOrderDetails(n.order_id);
  } else if (n.type === 'delivery' && (n.message || '').includes('shared their delivery location')) {
    window.switchPanel('delivery-link');
  }
};

// Permanently removes one notification -- a quiet dismiss, no confirmation,
// matching clearing a single notification on a phone.
window.clearNotification = async function(id) {
  notifications = notifications.filter(item => item.id !== id);
  renderNotifications();
  updateNotificationBadge();
  const { error } = await supabase.from('notifications').delete().eq('id', id);
  if (error) console.warn('Could not clear notification:', error);
};

// Clears whatever the current tab/search is showing -- same "acts on what's
// filtered" rule the COD Records export uses -- so clearing from the
// Payments tab only removes payment notifications, not everything.
window.clearAllNotifications = async function() {
  const toClear = filteredNotifications();
  if (!toClear.length) return;
  const scopeLabel = toClear.length === notifications.length ? 'all notifications' : `these ${toClear.length} notifications`;
  if (!window.confirm(`Clear ${scopeLabel}? This cannot be undone.`)) return;
  const ids = toClear.map(n => n.id);
  notifications = notifications.filter(item => !ids.includes(item.id));
  renderNotifications();
  updateNotificationBadge();
  const { error } = await supabase.from('notifications').delete().in('id', ids);
  if (error) console.warn('Could not clear notifications:', error);
};

// Settings tabs: one section at a time. The Save button is shown only on the
// tabs that use it (Security has its own button; Preferences saves instantly).
window.switchSettingsTab = function(pane) {
  document.querySelectorAll('#panel-settings .settings-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.pane === pane));
  document.querySelectorAll('#panel-settings .settings-pane').forEach(section => section.classList.toggle('active', section.dataset.pane === pane));
  const actions = el('#settFormActions');
  if (actions) actions.style.display = ['security', 'preferences'].includes(pane) ? 'none' : '';
};

// Bank details sit in their own private table (only this business and admins
// can read them), so they are fetched separately from the business profile.
async function loadBankDetails() {
  if (!business?.id) return;
  const { data, error } = await supabase
    .from('business_bank_details')
    .select('account_name, bank_name, account_type, account_number')
    .eq('business_client_id', business.id)
    .maybeSingle();
  if (error) console.warn('Could not load bank details:', error);
  if (el('#settBankAccountName')) el('#settBankAccountName').value = data?.account_name || '';
  if (el('#settBankName')) el('#settBankName').value = data?.bank_name || '';
  if (el('#settBankAccountType')) el('#settBankAccountType').value = data?.account_type || '';
  if (el('#settBankAccountNumber')) el('#settBankAccountNumber').value = data?.account_number || '';
}

function renderSettings() {
  const first = el('#settFirstName');
  const last = el('#settLastName');
  const email = el('#settEmail');
  const phone = el('#settPhone');
  if (first) first.value = profile?.first_name || '';
  if (last) last.value = profile?.last_name || '';
  if (email) email.value = currentUser?.email || '';
  if (phone) phone.value = profile?.phone ? formatPhone(profile.phone) : '';

  const businessName = el('#settBusinessName');
  const businessType = el('#settBusinessType');
  const contactName = el('#settContactName');
  const contactPhone = el('#settContactPhone');
  const contactEmail = el('#settContactEmail');
  const pickupStreet = el('#settPickupStreet');
  const pickupArea = el('#settPickupArea');
  const pickupMapsLink = el('#settPickupMapsLink');
  const pickupHours = el('#settPickupHours');
  const remittanceFrequency = el('#settRemittanceFrequency');
  if (businessName) businessName.value = business?.business_name || '';
  if (businessType) businessType.value = business?.business_type || '';
  if (contactName) contactName.value = business?.contact_name || '';
  if (contactPhone) contactPhone.value = business?.phone ? formatPhone(business.phone) : '';
  if (contactEmail) contactEmail.value = business?.email || '';
  if (pickupStreet) pickupStreet.value = business?.default_pickup_street_name || '';
  if (pickupArea) pickupArea.value = business?.default_pickup_area_name || '';
  if (pickupMapsLink) pickupMapsLink.value = business?.default_pickup_maps_link || '';
  if (pickupHours) pickupHours.value = business?.default_pickup_hours || '';
  if (remittanceFrequency) remittanceFrequency.value = business?.remittance_frequency || '';
  loadBankDetails();

  // Password fields are never pre-filled -- always start blank.
  if (el('#settCurrentPass')) el('#settCurrentPass').value = '';
  if (el('#settNewPass')) el('#settNewPass').value = '';
  if (el('#settConfirmPass')) el('#settConfirmPass').value = '';
}

async function saveSettingsForm(event) {
  event.preventDefault();
  if (!business?.id) return window.vdNotify('Settings Not Ready', 'Business account is still loading.', 'warning');

  const businessName = el('#settBusinessName')?.value.trim() || '';
  if (!businessName) return window.vdNotify('Business Name Required', 'Enter your business name.', 'warning');

  const saveBtn = el('#settSaveBtn');
  if (saveBtn) saveBtn.disabled = true;

  const { error } = await supabase.rpc('business_update_settings', {
    p_business_name: businessName,
    p_business_type: el('#settBusinessType')?.value || null,
    p_contact_name: el('#settContactName')?.value.trim() || null,
    p_contact_phone: formatPhone(el('#settContactPhone')?.value.trim() || '') || null,
    p_contact_email: el('#settContactEmail')?.value.trim() || null,
    p_pickup_street_name: el('#settPickupStreet')?.value.trim() || null,
    p_pickup_area_name: el('#settPickupArea')?.value.trim() || null,
    p_pickup_maps_link: el('#settPickupMapsLink')?.value.trim() || null,
    p_pickup_hours: el('#settPickupHours')?.value.trim() || null,
    p_remittance_frequency: el('#settRemittanceFrequency')?.value || null,
    p_first_name: el('#settFirstName')?.value.trim() || null,
    p_last_name: el('#settLastName')?.value.trim() || null,
    p_personal_phone: formatPhone(el('#settPhone')?.value.trim() || '') || null
  });

  if (error) {
    if (saveBtn) saveBtn.disabled = false;
    window.vdNotify('Settings Not Saved', error.message || 'Could not save your settings.', 'error');
    return;
  }

  // Bank details are saved by their own function, so the older settings
  // function above stays exactly as it was.
  const bankNumber = (el('#settBankAccountNumber')?.value || '').replace(/[\s-]+/g, '');
  if (bankNumber && !/^\d{4,20}$/.test(bankNumber)) {
    if (saveBtn) saveBtn.disabled = false;
    window.vdNotify('Bank Details Not Saved', 'The account number should be digits only (4 to 20 digits). Your other settings were saved.', 'warning');
    await loadBusinessData();
    return;
  }
  const { error: bankError } = await supabase.rpc('business_update_bank_details', {
    p_account_name: el('#settBankAccountName')?.value.trim() || null,
    p_bank_name: el('#settBankName')?.value.trim() || null,
    p_account_type: el('#settBankAccountType')?.value || null,
    p_account_number: bankNumber || null
  });
  if (saveBtn) saveBtn.disabled = false;
  if (bankError) {
    await loadBusinessData();
    window.vdNotify('Bank Details Not Saved', (bankError.message || 'Could not save your bank details.') + ' Your other settings were saved.', 'error');
    return;
  }

  await loadBusinessData();
  window.switchPanel('settings');
  window.vdNotify('Settings Saved', 'Your business profile was updated.', 'success');
}

async function saveSettingsPassword(event) {
  event.preventDefault();
  const currentPassword = el('#settCurrentPass')?.value || '';
  const newPassword = el('#settNewPass')?.value || '';
  const confirmPassword = el('#settConfirmPass')?.value || '';

  if (!currentPassword || !newPassword) return window.vdNotify('Password Required', 'Enter your current password and a new password.', 'warning');
  if (newPassword.length < 8) return window.vdNotify('Password Too Short', 'New password must be at least 8 characters.', 'warning');
  if (newPassword !== confirmPassword) return window.vdNotify('Passwords Do Not Match', 'New password and confirmation must match.', 'warning');

  const passwordBtn = el('#settPasswordBtn');
  if (passwordBtn) passwordBtn.disabled = true;

  // Re-verifies the current password before changing it, rather than
  // trusting the open session alone -- signInWithPassword re-authenticates
  // without disturbing the existing session if it succeeds.
  const { error: reauthError } = await supabase.auth.signInWithPassword({
    email: currentUser?.email || '',
    password: currentPassword
  });
  if (reauthError) {
    if (passwordBtn) passwordBtn.disabled = false;
    window.vdNotify('Current Password Incorrect', 'That current password is not correct.', 'error');
    return;
  }

  const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
  if (passwordBtn) passwordBtn.disabled = false;
  if (updateError) {
    window.vdNotify('Password Not Changed', updateError.message || 'Could not update your password.', 'error');
    return;
  }

  if (el('#settCurrentPass')) el('#settCurrentPass').value = '';
  if (el('#settNewPass')) el('#settNewPass').value = '';
  if (el('#settConfirmPass')) el('#settConfirmPass').value = '';
  window.vdNotify('Password Updated', 'Your password was changed successfully.', 'success');
}

function deliveryDraftLink(token) {
  const base = window.location.origin + window.location.pathname.replace(/dashboard\.html$/, 'delivery-link.html');
  return base + '?token=' + encodeURIComponent(token || '');
}

function deliveryLinkStatusBadge(status) {
  const labels = {
    draft_created: 'Waiting on Customer',
    customer_completed: 'Pending Review',
    submitted_as_order: 'Submitted as Order',
    cancelled: 'Cancelled',
    expired: 'Expired'
  };
  const cls = status === 'customer_completed' ? 'pending'
    : status === 'submitted_as_order' ? 'delivered'
      : status === 'cancelled' || status === 'expired' ? 'cancelled'
        : 'picked-up';
  return '<span class="status-badge ' + cls + '">' + escapeHtml(labels[status] || status || 'Draft') + '</span>';
}

function selectedLinkCatalogItems() {
  return [...linkCatalogSelection.entries()]
    .map(([itemId, quantity]) => {
      const item = catalogItems.find(row => row.id === itemId && row.active);
      return item ? { item, quantity: Math.max(Number(quantity) || 1, 1) } : null;
    })
    .filter(Boolean);
}

function linkCatalogTotal() {
  return selectedLinkCatalogItems().reduce((sum, entry) => sum + Number(entry.item.item_cost || 0) * entry.quantity, 0);
}

function syncLinkCatalogFields() {
  const selected = selectedLinkCatalogItems();
  const total = linkCatalogTotal();
  // Catalogue picks are kept separate: the manual item and amount fields stay blank
  // (they are for extra, non-catalogue items) and are combined when the link is created.
  const totalEl = el('#linkCatalogTotal');
  const extra = Number(el('#linkPackageAmount')?.value || 0);
  const grandEl = el('#linkGrandTotalValue');
  if (grandEl) grandEl.textContent = money(total + (Number.isFinite(extra) && extra > 0 ? extra : 0));
  if (selected.length) {
    if (totalEl) totalEl.textContent = 'Catalogue total: ' + money(total);
  } else if (totalEl) {
    totalEl.textContent = '';
  }
}

function renderLinkCatalogSelector() {
  const target = el('#linkCatalogSelector');
  const selectedTarget = el('#linkCatalogSelected');
  if (!target || !selectedTarget) return;
  const search = String(el('#linkCatalogSearch')?.value || '').trim().toLowerCase();
  const available = catalogItems
    .filter(item => item.active)
    .filter(item => !search || [item.item_name, item.additional_notes].some(value => String(value || '').toLowerCase().includes(search)))
    .sort((a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')))
    .slice(0, 18);

  // Type-ahead: the list only appears while the client is typing, and only shows matches.
  if (!search) {
    target.classList.remove('open');
    target.innerHTML = '';
  } else {
    target.innerHTML = available.map(item => (
      '<button type="button" class="dl-suggest-item" onmousedown="event.preventDefault()" onclick="toggleLinkCatalogItem(\'' + item.id + '\')">'
      + '<span style="min-width:0; overflow-wrap:anywhere; font-weight:600;">' + escapeHtml(item.item_name) + (linkCatalogSelection.has(item.id) ? ' ✓' : '') + '</span>'
      + '<small>' + money(item.item_cost) + '</small>'
      + '</button>'
    )).join('') || '<div class="dl-suggest-empty">No matching items in your catalogue.</div>';
    target.classList.add('open');
  }

  selectedTarget.innerHTML = selectedLinkCatalogItems().map(entry => {
    const item = entry.item;
    return '<div style="display:flex; align-items:center; justify-content:space-between; gap:0.75rem; padding:0.65rem 0.75rem; background:#ffffff; border:1px solid #dcecea; border-radius:8px; flex-wrap:wrap;">'
      + '<div style="font-weight:700; color:#1a1a1a;">' + escapeHtml(item.item_name) + '<div style="font-size:0.78rem; color:#6a6a6a; font-weight:500;">' + money(item.item_cost) + ' each</div></div>'
      + '<div style="display:flex; align-items:center; gap:0.5rem;"><label style="font-size:0.78rem; color:#6a6a6a;">Qty</label><input class="input" type="number" min="1" step="1" value="' + entry.quantity + '" style="width:82px; padding:0.55rem 0.65rem;" onchange="setLinkCatalogQuantity(\'' + item.id + '\', this.value, true)" oninput="setLinkCatalogQuantity(\'' + item.id + '\', this.value, false)"><button type="button" class="btn btn-ghost" style="padding:0.45rem 0.65rem; font-size:0.82rem;" onclick="removeLinkCatalogItem(\'' + item.id + '\')">Remove</button></div>'
      + '</div>';
  }).join('');
  syncLinkCatalogFields();
}

window.renderLinkCatalogSelector = renderLinkCatalogSelector;
window.toggleLinkCatalogItem = function(itemId) {
  if (linkCatalogSelection.has(itemId)) linkCatalogSelection.delete(itemId);
  else linkCatalogSelection.set(itemId, 1);
  // Picked from the type-ahead: clear the search so the list closes.
  if (el('#linkCatalogSearch')) el('#linkCatalogSearch').value = '';
  renderLinkCatalogSelector();
  renderLinkCatalogPicker();
};

function renderLinkCatalogPicker() {
  const list = el('#linkPickerList');
  if (!list) return;
  const search = String(el('#linkPickerSearch')?.value || '').trim().toLowerCase();
  const rows = catalogItems
    .filter(item => item.active)
    .filter(item => !search || [item.item_name, item.additional_notes].some(value => String(value || '').toLowerCase().includes(search)))
    .sort((a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')));
  list.innerHTML = rows.map(item => {
    const picked = linkCatalogSelection.has(item.id);
    return '<button type="button" class="dl-suggest-item' + (picked ? ' picked' : '') + '" onclick="pickLinkCatalogItem(\'' + item.id + '\')">'
      + '<span style="min-width:0; overflow-wrap:anywhere;">' + escapeHtml(item.item_name) + (picked ? ' ✓' : '') + '</span>'
      + '<small>' + money(item.item_cost) + '</small></button>';
  }).join('') || '<div class="dl-suggest-empty">No active items in your catalogue.</div>';
}
window.renderLinkCatalogPicker = renderLinkCatalogPicker;
window.pickLinkCatalogItem = function(itemId) {
  if (linkCatalogSelection.has(itemId)) linkCatalogSelection.delete(itemId);
  else linkCatalogSelection.set(itemId, 1);
  renderLinkCatalogSelector();
  renderLinkCatalogPicker();
};
window.openLinkCatalogPicker = function() {
  if (el('#linkPickerSearch')) el('#linkPickerSearch').value = '';
  renderLinkCatalogPicker();
  el('#linkCatalogPicker')?.classList.add('active');
};
window.closeLinkCatalogPicker = function() {
  el('#linkCatalogPicker')?.classList.remove('active');
};
window.setLinkCatalogQuantity = function(itemId, value, commit) {
  if (!linkCatalogSelection.has(itemId)) return;
  if (commit) {
    linkCatalogSelection.set(itemId, Math.max(parseInt(value, 10) || 1, 1));
    renderLinkCatalogSelector();
    return;
  }
  // Still typing: only accept fully-typed positive numbers and never re-render the input
  // itself, otherwise clearing the field to type a new quantity gets stomped back to "1"
  // on every keystroke and the input loses focus/cursor position.
  const parsed = parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    linkCatalogSelection.set(itemId, parsed);
    syncLinkCatalogFields();
  }
};
window.removeLinkCatalogItem = function(itemId) {
  linkCatalogSelection.delete(itemId);
  renderLinkCatalogSelector();
};
window.clearLinkCatalogSelection = function() {
  linkCatalogSelection.clear();
  if (el('#linkCatalogSearch')) el('#linkCatalogSearch').value = '';
  renderLinkCatalogSelector();
};

function resetDeliveryLinkDraftForm() {
  el('#deliveryLinkDraftForm')?.reset();
  linkCatalogSelection.clear();
  if (el('#linkCatalogSearch')) el('#linkCatalogSearch').value = '';
  renderLinkCatalogSelector();
}
window.resetDeliveryLinkDraftForm = resetDeliveryLinkDraftForm;
window.syncLinkCatalogFields = syncLinkCatalogFields;

window.openDeliveryLinkModal = function() {
  renderLinkCatalogSelector();
  el('#deliveryLinkModal')?.classList.add('active');
};
window.closeDeliveryLinkModal = function() {
  el('#deliveryLinkModal')?.classList.remove('active');
};
document.addEventListener('click', (event) => {
  if (event.target && event.target.id === 'deliveryLinkModal') window.closeDeliveryLinkModal();
  if (!event.target.closest?.('.dl-search-group')) el('#linkCatalogSelector')?.classList.remove('open');
});

// Shared by both the desktop table row and the mobile card below, so the
// Copy/WhatsApp/Review/Cancel buttons for a delivery-link draft are built
// in exactly one place.
function deliveryLinkDraftActionsHtml(draft) {
  const canCancel = draft.status === 'draft_created' || draft.status === 'customer_completed';
  const canReview = draft.status === 'customer_completed';
  return '<div style="display:flex; gap:0.45rem; flex-wrap:wrap; margin-top:0.65rem;">'
    + '<button type="button" class="btn btn-ghost" style="padding:0.45rem 0.7rem; font-size:0.82rem;" onclick="event.stopPropagation(); copyDraftDeliveryLink(\'' + draft.id + '\')">Copy</button>'
    + (['draft_created', 'customer_completed'].includes(draft.status) ? '<button type="button" class="btn btn-primary" style="padding:0.45rem 0.7rem; font-size:0.82rem;" onclick="event.stopPropagation(); sendDraftDeliveryLinkWhatsApp(\'' + draft.id + '\')">WhatsApp</button>' : '')
    + (canReview ? '<button type="button" class="btn btn-primary" style="padding:0.45rem 0.7rem; font-size:0.82rem;" onclick="event.stopPropagation(); openDeliveryLinkReview(\'' + draft.id + '\')">Review</button>' : '')
    + (canCancel ? '<button type="button" class="btn btn-ghost" style="padding:0.45rem 0.7rem; font-size:0.82rem;" onclick="event.stopPropagation(); cancelDraftDeliveryLink(\'' + draft.id + '\')">Cancel</button>' : '')
    + '</div>';
}

// Mobile-card twin of the Delivery Links table row below -- same fields
// (item/link, amount, status, customer, actions) stacked for small screens,
// reusing the .order-card markup/CSS already used elsewhere in the app.
function deliveryLinkCardHtml(draft) {
  const link = deliveryDraftLink(draft.link_token);
  return `
    <div class="order-card">
      <div class="order-card-head">
        <span class="order-card-num" style="font-size:0.84rem;">${escapeHtml(draft.item_name)}</span>
        <div class="order-card-head-right">
          <span class="order-card-cost" style="font-size:0.84rem;">${money(draft.package_amount)}</span>
        </div>
      </div>
      <div class="order-card-line" style="word-break:break-all;">${escapeHtml(link)}</div>
      <div class="order-card-name-row">
        ${deliveryLinkStatusBadge(draft.status)}
        ${draft.customer_name ? `<span class="order-card-line" style="margin:0;">${escapeHtml(draft.customer_name)}</span>` : ''}
      </div>
      ${deliveryLinkDraftActionsHtml(draft)}
    </div>
  `;
}

function renderBusinessLinkBox() {
  const input = el('#bizLinkInput');
  if (!input) return;
  const slug = business?.slug || '';
  const link = slug ? `${window.location.origin}/virtudrop/delivery-form.html?business=${encodeURIComponent(slug)}` : '';
  input.value = link;
  const copyBtn = el('#bizLinkCopyBtn');
  const waBtn = el('#bizLinkWaBtn');
  if (copyBtn) copyBtn.onclick = async () => {
    if (!link) return window.vdNotify('No link yet', 'Your business link is not ready yet.', 'info');
    try { await navigator.clipboard.writeText(link); } catch (_) { input.select(); document.execCommand('copy'); }
    window.vdNotify('Link copied', 'Your delivery link is copied. Paste it anywhere.', 'success');
  };
  if (waBtn) waBtn.onclick = () => {
    if (!link) return window.vdNotify('No link yet', 'Your business link is not ready yet.', 'info');
    window.open('https://wa.me/?text=' + encodeURIComponent('Please enter your delivery details here: ' + link), '_blank', 'noopener');
  };
}

function renderDeliveryLink() {
  renderBusinessLinkBox();
  renderLinkCatalogSelector();
  const body = el('#deliveryLinkDraftsBody');
  if (!body) return;
  const filter = el('#deliveryLinkStatusFilter')?.value || 'active';
  const activeStatuses = ['draft_created', 'customer_completed'];
  const rows = deliveryLinkDrafts
    .filter(draft => filter === 'all' || (filter === 'active' ? activeStatuses.includes(draft.status) : draft.status === filter))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  body.innerHTML = rows.map(draft => {
    const link = deliveryDraftLink(draft.link_token);
    const actions = deliveryLinkDraftActionsHtml(draft);
    return '<tr>'
      + '<td style="padding:0.9rem 1rem; border-bottom:1px solid #f0f0f0; vertical-align:top;"><div style="font-weight:700; color:#1a1a1a;">' + escapeHtml(draft.item_name) + '</div><div style="font-size:0.78rem; color:#6a6a6a; word-break:break-all; margin-top:0.2rem;">' + escapeHtml(link) + '</div>' + actions + '</td>'
      + '<td style="padding:0.9rem 1rem; border-bottom:1px solid #f0f0f0; text-align:right; vertical-align:top; font-weight:700;">' + money(draft.package_amount) + '</td>'
      + '<td style="padding:0.9rem 1rem; border-bottom:1px solid #f0f0f0; vertical-align:top;">' + deliveryLinkStatusBadge(draft.status) + (draft.customer_name ? '<div style="font-size:0.78rem; color:#6a6a6a; margin-top:0.25rem;">' + escapeHtml(draft.customer_name) + '</div>' : '') + '</td>'
      + '</tr>';
  }).join('') || '<tr><td colspan="3" style="padding:1rem; color:#6a6a6a;">No delivery links match this view.</td></tr>';
  const cardsEl = el('#deliveryLinkDraftsCards');
  if (cardsEl) cardsEl.innerHTML = rows.length ? rows.map(deliveryLinkCardHtml).join('') : '<p style="color:#6a6a6a;">No delivery links match this view.</p>';
}

// Kebab menu reuses the same .order-kebab/.order-kebab-menu markup and
// toggleOrderKebabMenu()/closeOrderKebabMenus() JS as the order cards --
// one open/close mechanism for every kebab menu in the app, not a second one.
function catalogItemKebabMenu(item) {
  return `
    <div class="order-kebab">
      <button type="button" class="order-kebab-btn" title="More actions" onclick="event.stopPropagation(); toggleOrderKebabMenu(this)">⋮</button>
      <div class="order-kebab-menu">
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); editCatalogItem('${item.id}')">Edit Item</button>
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); toggleCatalogItem('${item.id}')">${item.active ? 'Deactivate' : 'Activate'}</button>
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); duplicateCatalogItem('${item.id}')">Duplicate</button>
        <button type="button" class="kebab-menu-item danger" onclick="event.stopPropagation(); closeOrderKebabMenus(); deleteCatalogItem('${item.id}')">Delete</button>
      </div>
    </div>
  `;
}

function catalogItemCardHtml(item) {
  const notes = item.additional_notes ? `<div class="catalog-item-notes">${escapeHtml(item.additional_notes)}</div>` : '';
  return `
    <div class="catalog-item-card">
      <div class="catalog-item-info">
        <div class="catalog-item-name">${escapeHtml(item.item_name)}</div>
        ${notes}
        <div class="catalog-item-status"><span class="catalog-status-dot ${item.active ? 'active' : ''}"></span>${item.active ? 'Active' : 'Inactive'}</div>
      </div>
      <div class="catalog-item-price">${money(item.item_cost)}</div>
      ${catalogItemKebabMenu(item)}
    </div>
  `;
}

const catalogSortComparators = {
  name_asc: (a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')),
  price_asc: (a, b) => Number(a.item_cost || 0) - Number(b.item_cost || 0),
  price_desc: (a, b) => Number(b.item_cost || 0) - Number(a.item_cost || 0)
};

let catalogPage = 1;
let catalogLastKey = '';
function renderCatalog() {
  const list = el('#catalogItemsList');
  if (!list) return;
  const search = String(el('#catalogSearch')?.value || '').trim().toLowerCase();
  const status = el('#catalogStatusFilter')?.value || 'active';
  const sort = el('#catalogSortFilter')?.value || 'name_asc';
  const items = catalogItems
    .filter(item => {
      if (status === 'active' && !item.active) return false;
      if (status === 'inactive' && item.active) return false;
      if (!search) return true;
      return [item.item_name, item.additional_notes].some(value => String(value || '').toLowerCase().includes(search));
    })
    .sort(catalogSortComparators[sort] || catalogSortComparators.name_asc);

  const key = [search, status, sort].join('|');
  if (key !== catalogLastKey) { catalogLastKey = key; catalogPage = 1; }
  const size = window.innerWidth <= 768 ? listPageSize(520, 54) : listPageSize(445);
  const pages = Math.max(1, Math.ceil(items.length / size));
  catalogPage = Math.min(Math.max(catalogPage, 1), pages);
  const slice = items.slice((catalogPage - 1) * size, catalogPage * size);

  list.innerHTML = slice.length
    ? `<table class="ov-table"><thead><tr><th>Item</th><th class="ex-hide-sm">Notes</th><th>Price</th><th></th></tr></thead><tbody>${
        slice.map(item => `
          <tr>
            <td><span class="cat-name">${escapeHtml(item.item_name)}<span class="cat-status"><span class="catalog-status-dot ${item.active ? 'active' : ''}"></span>${item.active ? 'Active' : 'Inactive'}</span></span>${item.additional_notes ? `<div class="ex-sub">${escapeHtml(item.additional_notes)}</div>` : ''}</td>
            <td class="ex-hide-sm ex-next">${escapeHtml(item.additional_notes || '')}</td>
            <td style="font-weight:800; color:#1F8F52; white-space:nowrap;">${money(item.item_cost)}</td>
            <td style="text-align:right;">${catalogItemKebabMenu(item)}</td>
          </tr>`).join('')
      }</tbody></table>`
    : '<p class="ov-empty">No catalog items match this view.</p>';
  const pager = el('#catalogPager');
  if (pager) pager.innerHTML = listPagerHtml(catalogPage, pages, items.length, size, 'goToCatalogPage');
}

window.goToCatalogPage = function(page) { catalogPage = page; renderCatalog(); };

window.renderCatalog = renderCatalog;


function selectedCatalogItems() {
  return [...orderCatalogSelection.entries()]
    .map(([itemId, quantity]) => {
      const item = catalogItems.find(row => row.id === itemId && row.active);
      return item ? { item, quantity: Math.max(Number(quantity) || 1, 1) } : null;
    })
    .filter(Boolean);
}

function orderCatalogTotal() {
  return selectedCatalogItems().reduce((sum, entry) => sum + Number(entry.item.item_cost || 0) * entry.quantity, 0);
}

function syncOrderCatalogFields() {
  const selected = selectedCatalogItems();
  const total = orderCatalogTotal();
  const packageDesc = el('#packageDesc');
  const codAmount = el('#codAmount');
  const totalEl = el('#orderCatalogTotal');

  if (selected.length) {
    const description = selected.map(entry => entry.item.item_name + (entry.quantity > 1 ? ' x' + entry.quantity : '')).join(', ');
    if (packageDesc) packageDesc.value = description;
    if (codAmount) codAmount.value = total.toFixed(2);
    if (totalEl) totalEl.textContent = 'Selected catalog total: ' + money(total);
  } else if (totalEl) {
    totalEl.textContent = 'No catalog items selected.';
  }

  if (typeof window.vdSyncBusinessAmountField === 'function') window.vdSyncBusinessAmountField();
  updateBizEstimate();
}

function renderOrderCatalogSelector() {
  const target = el('#orderCatalogSelector');
  const selectedTarget = el('#orderCatalogSelected');
  if (!target || !selectedTarget) return;
  const search = String(el('#orderCatalogSearch')?.value || '').trim().toLowerCase();
  const available = catalogItems
    .filter(item => item.active)
    .filter(item => !search || [item.item_name, item.additional_notes].some(value => String(value || '').toLowerCase().includes(search)))
    .sort((a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')))
    .slice(0, 18);

  target.innerHTML = available.map(item => {
    const selected = orderCatalogSelection.has(item.id);
    return '<button type="button" class="btn" style="justify-content:space-between; padding:0.75rem 0.85rem; border-color:' + (selected ? '#1F8F52' : '#dcecea') + '; background:' + (selected ? '#E8F3EC' : '#ffffff') + '; color:#122C2A; text-align:left;" onclick="toggleOrderCatalogItem(\'' + item.id + '\')">'
      + '<span style="min-width:0;"><span style="display:block; font-weight:700; overflow-wrap:anywhere;">' + escapeHtml(item.item_name) + '</span><span style="display:block; font-size:0.78rem; color:#6a6a6a;">' + money(item.item_cost) + '</span></span>'
      + '<span style="font-weight:800; color:#1F8F52;">' + (selected ? '✓' : '+') + '</span>'
      + '</button>';
  }).join('') || '<div style="padding:0.8rem; color:#6a6a6a; background:#fff; border:1px solid #edf3f2; border-radius:8px;">No active catalog items found.</div>';

  const selected = selectedCatalogItems();
  selectedTarget.innerHTML = selected.map(entry => {
    const item = entry.item;
    return '<div style="display:flex; align-items:center; justify-content:space-between; gap:0.75rem; padding:0.65rem 0.75rem; background:#ffffff; border:1px solid #dcecea; border-radius:8px; flex-wrap:wrap;">'
      + '<div style="font-weight:700; color:#1a1a1a;">' + escapeHtml(item.item_name) + '<div style="font-size:0.78rem; color:#6a6a6a; font-weight:500;">' + money(item.item_cost) + ' each</div></div>'
      + '<div style="display:flex; align-items:center; gap:0.5rem;"><label style="font-size:0.78rem; color:#6a6a6a;">Qty</label><input class="input" type="number" min="1" step="1" value="' + entry.quantity + '" style="width:82px; padding:0.55rem 0.65rem;" onchange="setOrderCatalogQuantity(\'' + item.id + '\', this.value, true)" oninput="setOrderCatalogQuantity(\'' + item.id + '\', this.value, false)"><button type="button" class="btn btn-ghost" style="padding:0.45rem 0.65rem; font-size:0.82rem;" onclick="removeOrderCatalogItem(\'' + item.id + '\')">Remove</button></div>'
      + '</div>';
  }).join('');
  syncOrderCatalogFields();
}

window.renderOrderCatalogSelector = renderOrderCatalogSelector;

window.toggleOrderCatalogItem = function(itemId) {
  if (orderCatalogSelection.has(itemId)) orderCatalogSelection.delete(itemId);
  else orderCatalogSelection.set(itemId, 1);
  renderOrderCatalogSelector();
};

window.setOrderCatalogQuantity = function(itemId, value, commit) {
  if (!orderCatalogSelection.has(itemId)) return;
  if (commit) {
    // Field lost focus (or Enter/step arrows) - normalize to a valid quantity and refresh the UI.
    const quantity = Math.max(parseInt(value, 10) || 1, 1);
    orderCatalogSelection.set(itemId, quantity);
    renderOrderCatalogSelector();
    return;
  }
  // Still typing: only accept fully-typed positive numbers and never re-render the input
  // itself, otherwise clearing the field to type a new quantity gets stomped back to "1"
  // on every keystroke and the input loses focus/cursor position.
  const parsed = parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    orderCatalogSelection.set(itemId, parsed);
    syncOrderCatalogFields();
  }
};

window.removeOrderCatalogItem = function(itemId) {
  orderCatalogSelection.delete(itemId);
  renderOrderCatalogSelector();
};

window.clearOrderCatalogSelection = function() {
  orderCatalogSelection.clear();
  if (el('#orderCatalogSearch')) el('#orderCatalogSearch').value = '';
  renderOrderCatalogSelector();
};

window.clearOrderCatalogSearchText = function() {
  const field = el('#orderCatalogSearch');
  if (field) field.value = '';
  renderOrderCatalogSelector();
  field?.focus();
};

// ── Repeat-customer autocomplete (New Order form) ──────────────────────
// Orders don't have a separate "customers" table, so previous customers
// are worked out from past orders: one entry per phone number (falling
// back to name when a phone isn't on file), keeping the most recent
// details on file for each.
function previousCustomersList() {
  const byKey = new Map();
  orders.forEach(order => {
    const name = String(order.customer_name || '').trim();
    if (!name) return;
    const digits = String(order.customer_phone || '').replace(/\D/g, '');
    const key = digits || name.toLowerCase();
    const existing = byKey.get(key);
    const createdAt = order.created_at || '';
    if (!existing || String(createdAt) > String(existing.created_at || '')) {
      byKey.set(key, {
        name,
        phone: order.customer_phone || '',
        house_number: order.house_number || '',
        street_name: order.street_name || '',
        area_name: order.area_name || '',
        maps_link: order.maps_link || '',
        created_at: createdAt
      });
    }
  });
  return [...byKey.values()].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

window.renderCustomerSuggestions = function() {
  const field = el('#recipientName');
  const box = el('#recipientNameSuggestions');
  if (!field || !box) return;
  const search = field.value.trim().toLowerCase();
  const searchDigits = search.replace(/\D/g, '');
  const list = previousCustomersList();
  const matches = (search
    ? list.filter(customer => customer.name.toLowerCase().includes(search)
      || (searchDigits && customer.phone.replace(/\D/g, '').includes(searchDigits)))
    : list
  ).slice(0, 6);

  window.__previousCustomerMatches = matches;
  if (!matches.length) {
    box.classList.remove('open');
    box.innerHTML = '';
    return;
  }

  box.innerHTML = matches.map((customer, index) => {
    const area = customer.area_name || customer.street_name || '';
    return '<button type="button" class="customer-suggest-item" onclick="selectPreviousCustomer(' + index + ')">'
      + '<span class="customer-suggest-name">' + escapeHtml(customer.name) + '</span>'
      + '<span class="customer-suggest-meta">' + escapeHtml(formatPhone(customer.phone)) + (area ? ' · ' + escapeHtml(area) : '') + '</span>'
      + '</button>';
  }).join('');
  box.classList.add('open');
};

window.hideCustomerSuggestionsSoon = function() {
  // Short delay so a click on a suggestion (which blurs the name field
  // first) still registers before the dropdown is hidden.
  setTimeout(() => { el('#recipientNameSuggestions')?.classList.remove('open'); }, 150);
};

window.selectPreviousCustomer = function(index) {
  const customer = (window.__previousCustomerMatches || [])[index];
  if (!customer) return;

  if (el('#recipientName')) el('#recipientName').value = customer.name;

  if (el('#recipientPhone')) {
    let digits = String(customer.phone || '').replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('1868')) digits = digits.slice(4);
    else if (digits.length === 10 && digits.startsWith('868')) digits = digits.slice(3);
    el('#recipientPhone').value = digits.length > 3 ? digits.slice(0, 3) + '-' + digits.slice(3, 7) : digits;
  }

  // Still fully editable afterwards -- this only prefills the fields.
  if (customer.maps_link) {
    if (el('#mapsLink')) el('#mapsLink').value = customer.maps_link;
    const shareBtn = all('.loc-tab').find(button => button.getAttribute('onclick')?.includes("'share'"));
    if (typeof window.switchLocTab === 'function') window.switchLocTab('share', shareBtn);
  } else if (customer.street_name || customer.area_name) {
    if (el('#houseNum')) el('#houseNum').value = customer.house_number || '';
    if (el('#streetName')) el('#streetName').value = customer.street_name || '';
    if (el('#areaName')) el('#areaName').value = customer.area_name || '';
    const manualBtn = all('.loc-tab').find(button => button.getAttribute('onclick')?.includes("'manual'"));
    if (typeof window.switchLocTab === 'function') window.switchLocTab('manual', manualBtn);
  }

  el('#recipientNameSuggestions')?.classList.remove('open');
  updateBizEstimate();
};

// ── Catalog item editor for an already-submitted order (Edit Order form) ──
// Mirrors the New Order form's catalog selector/quantity pattern above, but
// scoped to its own state (editCatalogSelection / editCustomItems) so it
// never touches the New Order form's selections.
function selectedEditCatalogItems() {
  return [...editCatalogSelection.entries()]
    .map(([itemId, quantity]) => {
      const item = catalogItems.find(row => row.id === itemId && row.active);
      return item ? { item, quantity: Math.max(Number(quantity) || 1, 1) } : null;
    })
    .filter(Boolean);
}

function editCatalogItemsTotal() {
  return selectedEditCatalogItems().reduce((sum, entry) => sum + Number(entry.item.item_cost || 0) * entry.quantity, 0);
}

// Rebuilds the single text line that gets saved (as "Package: ..." inside
// customer_notes, same as the New Order form), from the current catalog
// selections plus any "Other Items" entries.
function editItemsDescriptionText() {
  const catalogText = selectedEditCatalogItems()
    .map(entry => entry.item.item_name + (entry.quantity > 1 ? ' x' + entry.quantity : ''));
  const customText = editCustomItems
    .filter(row => row.text.trim())
    .map(row => row.text.trim() + (row.quantity > 1 ? ' x' + row.quantity : ''));
  return [...catalogText, ...customText].join(', ');
}

// Best-effort only: a submitted order's items live as one text line, not a
// linked list of catalog items, so re-opening it for edit can't always know
// for certain which catalog items were originally picked. Each comma
// -separated segment that matches an active catalog item's name (optionally
// with a trailing "xN") is restored into the catalog selector; anything
// left over becomes an editable "Other Item" line, so nothing already on
// the order is ever lost or silently dropped.
function seedEditItemsFromText(text) {
  editCatalogSelection.clear();
  editCustomItems = [];
  const segments = String(text || '').split(',').map(part => part.trim()).filter(Boolean);
  segments.forEach(segment => {
    const match = segment.match(/^(.*)\sx(\d+)$/i);
    const name = (match ? match[1] : segment).trim();
    const quantity = match ? Math.max(parseInt(match[2], 10) || 1, 1) : 1;
    const catalogMatch = catalogItems.find(row => row.active && String(row.item_name || '').toLowerCase() === name.toLowerCase());
    if (catalogMatch) {
      editCatalogSelection.set(catalogMatch.id, quantity);
    } else {
      editCustomItems.push({ uid: editCustomItemUidSeq++, text: segment, quantity: 1 });
    }
  });
}

function renderEditCatalogSelector() {
  const target = el('#editCatalogSelector');
  const selectedTarget = el('#editCatalogSelected');
  const customTarget = el('#editCustomItemsList');
  const totalEl = el('#editCatalogTotal');
  if (!target || !selectedTarget) return;

  const search = String(el('#editCatalogSearch')?.value || '').trim().toLowerCase();
  const available = catalogItems
    .filter(item => item.active)
    .filter(item => !search || [item.item_name, item.additional_notes].some(value => String(value || '').toLowerCase().includes(search)))
    .sort((a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')))
    .slice(0, 18);

  target.innerHTML = available.map(item => {
    const selected = editCatalogSelection.has(item.id);
    return '<button type="button" class="btn" style="justify-content:space-between; padding:0.75rem 0.85rem; border-color:' + (selected ? '#1F8F52' : '#dcecea') + '; background:' + (selected ? '#E8F3EC' : '#ffffff') + '; color:#122C2A; text-align:left;" onclick="toggleEditCatalogItem(\'' + item.id + '\')">'
      + '<span style="min-width:0;"><span style="display:block; font-weight:700; overflow-wrap:anywhere;">' + escapeHtml(item.item_name) + '</span><span style="display:block; font-size:0.78rem; color:#6a6a6a;">' + money(item.item_cost) + '</span></span>'
      + '<span style="font-weight:800; color:#1F8F52;">' + (selected ? '✓' : '+') + '</span>'
      + '</button>';
  }).join('') || '<div style="padding:0.8rem; color:#6a6a6a; background:#fff; border:1px solid #edf3f2; border-radius:8px;">No active catalog items found.</div>';

  const selected = selectedEditCatalogItems();
  selectedTarget.innerHTML = selected.map(entry => {
    const item = entry.item;
    return '<div style="display:flex; align-items:center; justify-content:space-between; gap:0.75rem; padding:0.65rem 0.75rem; background:#ffffff; border:1px solid #dcecea; border-radius:8px; flex-wrap:wrap;">'
      + '<div style="font-weight:700; color:#1a1a1a;">' + escapeHtml(item.item_name) + '<div style="font-size:0.78rem; color:#6a6a6a; font-weight:500;">' + money(item.item_cost) + ' each</div></div>'
      + '<div style="display:flex; align-items:center; gap:0.5rem;"><label style="font-size:0.78rem; color:#6a6a6a;">Qty</label><input class="input" type="number" min="1" step="1" value="' + entry.quantity + '" style="width:82px; padding:0.55rem 0.65rem;" onchange="setEditCatalogQuantity(\'' + item.id + '\', this.value, true)" oninput="setEditCatalogQuantity(\'' + item.id + '\', this.value, false)"><button type="button" class="btn btn-ghost" style="padding:0.45rem 0.65rem; font-size:0.82rem;" onclick="removeEditCatalogItem(\'' + item.id + '\')" aria-label="Remove item">&times;</button></div>'
      + '</div>';
  }).join('');

  if (customTarget) {
    customTarget.innerHTML = editCustomItems.length
      ? editCustomItems.map(row => {
        return '<div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">'
          + '<input class="input" type="text" value="' + escapeHtml(row.text) + '" placeholder="Item name" style="flex:1; min-width:150px;" onchange="setEditCustomItemText(' + row.uid + ', this.value)">'
          + '<label style="font-size:0.78rem; color:#6a6a6a;">Qty</label><input class="input" type="number" min="1" step="1" value="' + row.quantity + '" style="width:72px; padding:0.55rem 0.6rem;" onchange="setEditCustomItemQuantity(' + row.uid + ', this.value)">'
          + '<button type="button" class="btn btn-ghost" style="padding:0.45rem 0.65rem; font-size:0.82rem;" onclick="removeEditCustomItem(' + row.uid + ')" aria-label="Remove item">&times;</button>'
          + '</div>';
      }).join('')
      : '<div style="font-size:0.8rem; color:#9aa6a4;">No other items added.</div>';
  }

  const catalogTotal = editCatalogItemsTotal();
  if (totalEl) {
    totalEl.textContent = selected.length
      ? 'Catalog items total: ' + money(catalogTotal) + (editCustomItems.length ? ' (Other Items are priced manually, via the Package Amount below)' : '')
      : (editCustomItems.length ? 'Other Items are priced manually -- set the Package Amount below.' : 'No catalog items selected.');
  }

  // Keep Package Amount in step with catalog selections, same rule the New
  // Order form uses for its own amount field -- still a plain number input,
  // so it can always be adjusted by hand afterwards (e.g. to add the cost
  // of any Other Items, which have no catalog price to total automatically).
  if (selected.length && el('#editPackageValue')) {
    el('#editPackageValue').value = catalogTotal.toFixed(2);
  }
  syncBusinessEditSummary();
}
window.renderEditCatalogSelector = renderEditCatalogSelector;

window.toggleEditCatalogItem = function(itemId) {
  if (editCatalogSelection.has(itemId)) editCatalogSelection.delete(itemId);
  else editCatalogSelection.set(itemId, 1);
  renderEditCatalogSelector();
};

window.setEditCatalogQuantity = function(itemId, value, commit) {
  if (!editCatalogSelection.has(itemId)) return;
  if (commit) {
    const quantity = Math.max(parseInt(value, 10) || 1, 1);
    editCatalogSelection.set(itemId, quantity);
    renderEditCatalogSelector();
    return;
  }
  // Still typing: only accept fully-typed positive numbers, and update the
  // total/amount live without re-rendering the input itself -- same
  // cursor-safety reasoning as the New Order form's quantity field.
  const parsed = parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    editCatalogSelection.set(itemId, parsed);
    const catalogTotal = editCatalogItemsTotal();
    const totalEl = el('#editCatalogTotal');
    if (totalEl) totalEl.textContent = 'Catalog items total: ' + money(catalogTotal) + (editCustomItems.length ? ' (Other Items are priced manually, via the Package Amount below)' : '');
    if (el('#editPackageValue')) el('#editPackageValue').value = catalogTotal.toFixed(2);
    syncBusinessEditSummary();
  }
};

window.removeEditCatalogItem = function(itemId) {
  editCatalogSelection.delete(itemId);
  renderEditCatalogSelector();
};

window.clearEditCatalogSearchText = function() {
  const field = el('#editCatalogSearch');
  if (field) field.value = '';
  renderEditCatalogSelector();
  field?.focus();
};

window.addEditCustomItem = function() {
  editCustomItems.push({ uid: editCustomItemUidSeq++, text: '', quantity: 1 });
  renderEditCatalogSelector();
  const inputs = document.querySelectorAll('#editCustomItemsList input[type="text"]');
  inputs[inputs.length - 1]?.focus();
};

window.setEditCustomItemText = function(uid, value) {
  const row = editCustomItems.find(item => item.uid === uid);
  if (row) row.text = value;
  syncBusinessEditSummary();
};

window.setEditCustomItemQuantity = function(uid, value) {
  const row = editCustomItems.find(item => item.uid === uid);
  if (row) row.quantity = Math.max(parseInt(value, 10) || 1, 1);
};

window.removeEditCustomItem = function(uid) {
  editCustomItems = editCustomItems.filter(item => item.uid !== uid);
  renderEditCatalogSelector();
};

function resetCatalogForm() {
  const form = el('#catalogItemForm');
  form?.reset();
  if (el('#catalogItemId')) el('#catalogItemId').value = '';
  if (el('#catalogItemActive')) el('#catalogItemActive').value = 'true';
  setText('#catalogSaveBtn', 'Save Item');
}

window.resetCatalogForm = resetCatalogForm;

window.openCatalogAddModal = function() {
  resetCatalogForm();
  el('#catalogAddModal')?.classList.add('active');
};

window.closeCatalogAddModal = function() {
  el('#catalogAddModal')?.classList.remove('active');
  resetCatalogForm();
};

window.editCatalogItem = function(itemId) {
  const item = catalogItems.find(row => row.id === itemId);
  const modal = el('#catalogEditModal');
  if (!item || !modal) return;
  if (el('#catalogEditItemId')) el('#catalogEditItemId').value = item.id;
  if (el('#catalogEditItemName')) el('#catalogEditItemName').value = item.item_name || '';
  if (el('#catalogEditItemCost')) el('#catalogEditItemCost').value = Number(item.item_cost || 0).toFixed(2);
  if (el('#catalogEditItemNotes')) el('#catalogEditItemNotes').value = item.additional_notes || '';
  if (el('#catalogEditItemActive')) el('#catalogEditItemActive').value = item.active ? 'true' : 'false';
  modal.classList.add('active');
};

window.closeCatalogEditModal = function() {
  el('#catalogEditModal')?.classList.remove('active');
};

async function saveCatalogEditItem(event) {
  event.preventDefault();
  if (!business?.id) return window.vdNotify('Catalog Not Ready', 'Business account is still loading.', 'warning');
  const itemId = el('#catalogEditItemId')?.value || '';
  if (!itemId) return window.closeCatalogEditModal();
  const itemName = el('#catalogEditItemName')?.value.trim() || '';
  const itemCost = Number(el('#catalogEditItemCost')?.value || 0);
  const additionalNotes = el('#catalogEditItemNotes')?.value.trim() || null;
  const active = el('#catalogEditItemActive')?.value !== 'false';
  if (!itemName) return window.vdNotify('Catalog Item Required', 'Enter an item name.', 'warning');
  if (!Number.isFinite(itemCost) || itemCost < 0) return window.vdNotify('Catalog Cost Required', 'Enter a valid item cost.', 'warning');

  const payload = { item_name: itemName, item_cost: itemCost, additional_notes: additionalNotes, active };
  const { error } = await supabase
    .from('business_catalog_items')
    .update(payload)
    .eq('id', itemId)
    .eq('business_client_id', business.id);
  if (error) {
    window.vdNotify('Catalog Not Saved', error.message || 'Could not save catalog item.', 'error');
    return;
  }
  window.closeCatalogEditModal();
  await loadBusinessData();
  window.switchPanel('catalog');
  window.vdNotify('Catalog Saved', itemName + ' was updated.', 'success');
}

window.toggleCatalogItem = async function(itemId) {
  const item = catalogItems.find(row => row.id === itemId);
  if (!item) return;
  const { error } = await supabase
    .from('business_catalog_items')
    .update({ active: !item.active })
    .eq('id', itemId)
    .eq('business_client_id', business.id);
  if (error) {
    window.vdNotify('Catalog Not Updated', error.message || 'Could not update catalog item.', 'error');
    return;
  }
  await loadBusinessData();
  window.switchPanel('catalog');
};

window.duplicateCatalogItem = async function(itemId) {
  const item = catalogItems.find(row => row.id === itemId);
  if (!item || !business?.id) return;
  const payload = {
    business_client_id: business.id,
    item_name: (item.item_name || 'Item') + ' (Copy)',
    item_cost: item.item_cost,
    additional_notes: item.additional_notes,
    active: item.active
  };
  const { error } = await supabase.from('business_catalog_items').insert(payload);
  if (error) {
    window.vdNotify('Catalog Not Duplicated', error.message || 'Could not duplicate catalog item.', 'error');
    return;
  }
  await loadBusinessData();
  window.switchPanel('catalog');
  window.vdNotify('Catalog Item Duplicated', (item.item_name || 'Item') + ' was duplicated.', 'success');
};

// A real, permanent delete -- gated by an explicit confirm() in the browser
// (the same pattern used elsewhere for cancelling orders/links) so nothing
// is removed from the business's live catalog without them confirming it.
window.deleteCatalogItem = async function(itemId) {
  const item = catalogItems.find(row => row.id === itemId);
  if (!item || !business?.id) return;
  if (!window.confirm(`Delete "${item.item_name}" from your catalog? This cannot be undone.`)) return;
  const { error } = await supabase
    .from('business_catalog_items')
    .delete()
    .eq('id', itemId)
    .eq('business_client_id', business.id);
  if (error) {
    window.vdNotify('Catalog Not Deleted', error.message || 'Could not delete catalog item.', 'error');
    return;
  }
  await loadBusinessData();
  window.switchPanel('catalog');
  window.vdNotify('Catalog Item Deleted', item.item_name + ' was removed from your catalog.', 'success');
};

async function saveCatalogItem(event) {
  event.preventDefault();
  if (!business?.id) return window.vdNotify('Catalog Not Ready', 'Business account is still loading.', 'warning');
  const itemId = el('#catalogItemId')?.value || '';
  const itemName = el('#catalogItemName')?.value.trim() || '';
  const itemCost = Number(el('#catalogItemCost')?.value || 0);
  const additionalNotes = el('#catalogItemNotes')?.value.trim() || null;
  const active = el('#catalogItemActive')?.value !== 'false';
  if (!itemName) return window.vdNotify('Catalog Item Required', 'Enter an item name.', 'warning');
  if (!Number.isFinite(itemCost) || itemCost < 0) return window.vdNotify('Catalog Cost Required', 'Enter a valid item cost.', 'warning');

  const payload = {
    business_client_id: business.id,
    item_name: itemName,
    item_cost: itemCost,
    additional_notes: additionalNotes,
    active
  };
  const request = itemId
    ? supabase.from('business_catalog_items').update(payload).eq('id', itemId).eq('business_client_id', business.id)
    : supabase.from('business_catalog_items').insert(payload);
  const { error } = await request;
  if (error) {
    window.vdNotify('Catalog Not Saved', error.message || 'Could not save catalog item.', 'error');
    return;
  }
  window.closeCatalogAddModal();
  await loadBusinessData();
  window.switchPanel('catalog');
  window.vdNotify('Catalog Saved', itemName + ' was saved.', 'success');
}

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function parseCatalogCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const input = String(text || '').replace(/^\uFEFF/, '');

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const next = input[index + 1];
    if (inQuotes) {
      if (char === '"' && next === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  row.push(field);
  if (row.some(value => String(value).trim() !== '')) rows.push(row);
  return rows;
}

function normaliseCatalogActive(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return true;
  if (['true', 'yes', 'y', 'active', '1'].includes(text)) return true;
  if (['false', 'no', 'n', 'inactive', '0'].includes(text)) return false;
  return null;
}

function validateCatalogImport(text) {
  const rows = parseCatalogCsv(text);
  if (!rows.length) return { validRows: [], issues: ['The CSV file is empty.'] };
  const headers = rows[0].map(value => String(value || '').trim().toLowerCase());
  const required = ['item_name', 'item_cost'];
  const missing = required.filter(header => !headers.includes(header));
  if (missing.length) return { validRows: [], issues: ['Missing required column(s): ' + missing.join(', ')] };

  const indexOf = name => headers.indexOf(name);
  const nameIndex = indexOf('item_name');
  const costIndex = indexOf('item_cost');
  const notesIndex = indexOf('additional_notes');
  const activeIndex = indexOf('active');
  const issues = [];
  const validRows = [];

  rows.slice(1).forEach((row, offset) => {
    const rowNumber = offset + 2;
    if (!row.some(value => String(value || '').trim())) return;
    const itemName = String(row[nameIndex] || '').trim();
    const itemCost = Number(String(row[costIndex] || '').replace(/[$,]/g, '').trim());
    const additionalNotes = notesIndex >= 0 ? String(row[notesIndex] || '').trim() : '';
    const active = activeIndex >= 0 ? normaliseCatalogActive(row[activeIndex]) : true;

    if (!itemName) issues.push('Row ' + rowNumber + ': item_name is required.');
    if (!Number.isFinite(itemCost) || itemCost < 0) issues.push('Row ' + rowNumber + ': item_cost must be zero or higher.');
    if (active === null) issues.push('Row ' + rowNumber + ': active must be true/false, yes/no, or active/inactive.');
    if (itemName && Number.isFinite(itemCost) && itemCost >= 0 && active !== null) {
      validRows.push({
        business_client_id: business.id,
        item_name: itemName,
        item_cost: itemCost,
        additional_notes: additionalNotes || null,
        active
      });
    }
  });

  return { validRows, issues };
}

// Shared by the sample template and the real catalog export below, so
// there's one "turn these rows into a downloaded CSV" routine, not two.
function downloadCsvRows(filename, rows) {
  const csv = rows.map(row => row.map(csvEscape).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

window.downloadCatalogTemplate = function() {
  downloadCsvRows('VirtuDrop-Catalog-Template.csv', [
    ['item_name', 'item_cost', 'additional_notes', 'active'],
    ['Fruit basket', '150.00', 'Medium basket', 'active'],
    ['Gift box', '225.00', 'Handle with care', 'true']
  ]);
};

// Exports the business's actual current catalog (distinct from the sample
// template above), in the same column order importCatalogCsv() expects.
window.exportCatalogCsv = function() {
  const rows = [['item_name', 'item_cost', 'additional_notes', 'active']].concat(
    catalogItems.map(item => [
      item.item_name || '',
      Number(item.item_cost || 0).toFixed(2),
      item.additional_notes || '',
      item.active ? 'active' : 'inactive'
    ])
  );
  downloadCsvRows('VirtuDrop-Catalog-Export.csv', rows);
};

window.openCatalogUpload = function() {
  el('#catalogUploadInput')?.click();
};

async function importCatalogCsv(file) {
  if (!business?.id) return window.vdNotify('Catalog Not Ready', 'Business account is still loading.', 'warning');
  if (!file) return;
  const text = await file.text();
  const { validRows, issues } = validateCatalogImport(text);
  if (issues.length) {
    window.vdNotify('Catalog Import Needs Fixes', issues.slice(0, 5).join(' | ') + (issues.length > 5 ? ' | More errors omitted.' : ''), 'error');
    return;
  }
  if (!validRows.length) {
    window.vdNotify('Catalog Import Empty', 'No catalog rows were found after the header.', 'warning');
    return;
  }
  const { error } = await supabase.from('business_catalog_items').insert(validRows);
  if (error) {
    window.vdNotify('Catalog Import Failed', error.message || 'Could not import catalog items.', 'error');
    return;
  }
  await loadBusinessData();
  window.switchPanel('catalog');
  window.vdNotify('Catalog Imported', validRows.length + ' item' + (validRows.length === 1 ? '' : 's') + ' imported.', 'success');
}

function normaliseBulkPaymentOption(value) {
  const text = String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (['cod', 'cash-on-delivery', 'customer-pays-package-and-delivery', 'customer-pays-package-delivery'].includes(text)) return 'cod';
  if (['cod-client-delivery', 'customer-pays-package-only', 'business-pays-delivery'].includes(text)) return 'cod-client-delivery';
  if (['pkg-online', 'package-paid-online', 'customer-already-paid-online', 'customer-pays-delivery-only'].includes(text)) return 'pkg-online';
  if (['all-online', 'business-pays-all-online', 'business-pays-delivery-all-online', 'business-pays-all'].includes(text)) return 'all-online';
  return '';
}

// Validates one bulk-order row's CURRENT fields and returns a plain list of
// problem strings (no CSV/row-number concerns here) -- used both right after
// the CSV is parsed and again every time a row is edited in the Review step,
// so a row's status always reflects what's actually in it.
function bulkRowIssues(row) {
  const issues = [];
  const phoneDigits = String(row.phoneDigits || '').replace(/\D/g, '').replace(/^868/, '');
  if (!row.customerName || row.customerName.trim().length < 2) issues.push('Customer name is required.');
  if (phoneDigits.length !== 7) issues.push('Phone must be a valid 7-digit Trinidad number.');
  if (!row.streetName && !row.areaName && !row.mapsLink) issues.push('Enter a street name/area or a maps link.');
  if (!row.itemName) issues.push('Item name is required.');
  const amount = Number(row.packageAmount);
  if (!Number.isFinite(amount) || amount < 0) issues.push('Package amount must be zero or higher.');
  if (!row.paymentOption) issues.push('Payment option is invalid.');
  return issues;
}

// Parses the uploaded CSV into the editable bulkRows model. Distinct from
// validateCatalogImport/parseCatalogCsv's "collect valid rows, drop the
// rest" shape -- every row (valid or not) is kept here, since the Review
// and Edit step needs to show and let the business fix error rows, not
// silently skip them.
function parseBulkOrderCsv(text) {
  const rows = parseCatalogCsv(text);
  if (!rows.length) return { rows: [], headerIssue: 'The CSV file is empty.' };
  const headers = rows[0].map(value => String(value || '').trim().toLowerCase());
  const required = ['customer_name', 'customer_phone', 'item_name', 'package_amount', 'payment_option'];
  const missing = required.filter(header => !headers.includes(header));
  if (missing.length) return { rows: [], headerIssue: 'Missing required column(s): ' + missing.join(', ') };

  const indexOf = name => headers.indexOf(name);
  const get = (row, name) => {
    const index = indexOf(name);
    return index >= 0 ? String(row[index] || '').trim() : '';
  };

  const parsed = [];
  rows.slice(1).forEach((row, offset) => {
    if (!row.some(value => String(value || '').trim())) return;
    const entry = {
      rowNumber: offset + 2,
      customerName: get(row, 'customer_name'),
      phoneDigits: get(row, 'customer_phone').replace(/\D/g, '').replace(/^868/, ''),
      streetName: get(row, 'street_name'),
      areaName: get(row, 'area'),
      mapsLink: get(row, 'maps_link'),
      itemName: get(row, 'item_name'),
      packageAmount: Number(get(row, 'package_amount').replace(/[$,]/g, '')),
      paymentOption: normaliseBulkPaymentOption(get(row, 'payment_option')),
      notes: get(row, 'notes'),
      removed: false,
      duplicate: false
    };
    entry.issues = bulkRowIssues(entry);
    parsed.push(entry);
  });
  return { rows: parsed, headerIssue: '' };
}

// Duplicate detection is scoped to THIS uploaded batch only (matched on
// phone + item name) -- it does not check against orders already live in
// the business's account. Flagged to the user in the completion report.
function computeBulkDuplicates(rows) {
  const groups = new Map();
  rows.forEach(row => {
    row.duplicate = false;
    if (row.removed) return;
    const key = (row.phoneDigits || '') + '|' + String(row.itemName || '').trim().toLowerCase();
    if (!row.phoneDigits || !row.itemName) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  groups.forEach(group => {
    if (group.length > 1) group.forEach(row => { row.duplicate = true; });
  });
}

function bulkCounts() {
  const activeRows = bulkRows.filter(row => !row.removed);
  return {
    total: activeRows.length,
    valid: activeRows.filter(row => !row.issues.length).length,
    errors: activeRows.filter(row => row.issues.length).length,
    duplicates: activeRows.filter(row => row.duplicate).length
  };
}

// Returns {row, i} pairs (i = index into the full bulkRows array) rather
// than bare rows, so edit/remove actions on a filtered/searched view still
// target the right row in the underlying model.
function filteredBulkRows() {
  const text = bulkSearchText.trim().toLowerCase();
  return bulkRows
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => {
      if (row.removed) return false;
      if (bulkTab === 'valid' && row.issues.length) return false;
      if (bulkTab === 'errors' && !row.issues.length) return false;
      if (!text) return true;
      const haystack = [row.customerName, row.phoneDigits, row.streetName, row.areaName, row.itemName].join(' ').toLowerCase();
      return haystack.includes(text);
    });
}

function bulkRowAddress(row) {
  return [row.streetName, row.areaName].filter(Boolean).join(', ') || (row.mapsLink ? 'Maps link provided' : '—');
}

function bulkRowItemText(row) {
  return row.itemName + (Number.isFinite(row.packageAmount) ? ' (TTD ' + Number(row.packageAmount).toFixed(2) + ')' : '');
}

function bulkRowDupTag(row) {
  return row.duplicate ? ' <span style="color:#c97c1f; font-size:0.75rem; font-weight:700;">(dup)</span>' : '';
}

// Kebab reuses the same .order-kebab/.order-kebab-menu markup and
// toggleOrderKebabMenu()/closeOrderKebabMenus() JS as Orders/Catalog --
// only the menu items change.
function bulkRowKebabMenu(index) {
  return `
    <div class="order-kebab">
      <button type="button" class="order-kebab-btn" title="More actions" onclick="event.stopPropagation(); toggleOrderKebabMenu(this)">⋮</button>
      <div class="order-kebab-menu">
        <button type="button" class="kebab-menu-item" onclick="event.stopPropagation(); closeOrderKebabMenus(); editBulkRow(${index})">Edit Row</button>
        <button type="button" class="kebab-menu-item danger" onclick="event.stopPropagation(); closeOrderKebabMenus(); removeBulkRow(${index})">Remove Row</button>
      </div>
    </div>`;
}

function bulkRowTableRow(row, index) {
  const statusCls = row.issues.length ? 'error-row' : 'valid-row';
  const statusText = row.issues.length ? 'Error' : 'Valid';
  return `
    <tr>
      <td>${row.rowNumber - 1}</td>
      <td>${escapeHtml(row.customerName || '—')}${bulkRowDupTag(row)}</td>
      <td>${escapeHtml(bulkRowAddress(row))}</td>
      <td>${escapeHtml(bulkRowItemText(row))}</td>
      <td><span class="status-badge ${statusCls}">${statusText}</span></td>
      <td>${bulkRowKebabMenu(index)}</td>
    </tr>`;
}

function bulkRowCardHtml(row, index) {
  const statusCls = row.issues.length ? 'error-row' : 'valid-row';
  const statusText = row.issues.length ? 'Error' : 'Valid';
  return `
    <div class="bulk-row-card">
      <div class="bulk-row-card-top">
        <div>
          <div class="bulk-row-card-name">#${row.rowNumber - 1} ${escapeHtml(row.customerName || '—')}${bulkRowDupTag(row)}</div>
          <div class="bulk-row-card-meta">${escapeHtml(bulkRowAddress(row))}<br>${escapeHtml(bulkRowItemText(row))}</div>
        </div>
        ${bulkRowKebabMenu(index)}
      </div>
      <div style="margin-top:0.6rem;"><span class="status-badge ${statusCls}">${statusText}</span></div>
    </div>`;
}

window.renderBulkOrders = function() {
  const counts = bulkCounts();
  const hasRows = bulkRows.length > 0;
  if (el('#bulkStep2Card')) el('#bulkStep2Card').style.display = hasRows ? 'block' : 'none';
  if (el('#bulkStep3Card')) el('#bulkStep3Card').style.display = hasRows ? 'block' : 'none';
  const stepNow = !hasRows ? 1 : (counts.errors > 0 ? 3 : 4);
  all('#bulkStepper .bulk-stepper-item').forEach(item => {
    const n = Number(item.dataset.step);
    item.classList.toggle('active', n === stepNow);
    item.classList.toggle('done', n < stepNow);
  });
  if (!hasRows) return;

  setText('#bulkProcessedSub', counts.total + ' row' + (counts.total === 1 ? '' : 's') + ' found' + (bulkFileName ? ' in ' + bulkFileName : '') + '. Review the results below.');
  setText('#bulkValidCount', counts.valid);
  setText('#bulkErrorCount', counts.errors);
  setText('#bulkDuplicateCount', counts.duplicates);
  setText('#bulkTabAllCount', counts.total);
  setText('#bulkTabValidCount', counts.valid);
  setText('#bulkTabErrorsCount', counts.errors);
  setText('#bulkCreateCount', counts.valid);

  const errorBanner = el('#bulkErrorBanner');
  if (errorBanner) errorBanner.style.display = counts.errors ? 'block' : 'none';
  setText('#bulkErrorBannerText', counts.errors + (counts.errors === 1 ? ' row has errors.' : ' rows have errors.'));
  const errorDetails = el('#bulkErrorDetails');
  if (errorDetails) {
    const showDetails = bulkErrorDetailsOpen && counts.errors > 0;
    errorDetails.style.display = showDetails ? 'block' : 'none';
    if (showDetails) {
      const items = bulkRows.filter(row => !row.removed && row.issues.length).map(row =>
        '<li>Row ' + (row.rowNumber - 1) + ' (' + escapeHtml(row.customerName || 'unnamed') + '): ' + escapeHtml(row.issues.join(' ')) + '</li>'
      ).join('');
      errorDetails.innerHTML = '<ul class="bulk-error-details-list">' + items + '</ul>';
    }
  }

  const createBtn = el('#bulkCreateBtn');
  if (createBtn) createBtn.disabled = counts.valid === 0;

  const entries = filteredBulkRows();
  const tbody = el('#bulkRowsTableBody');
  if (tbody) tbody.innerHTML = entries.length ? entries.map(({ row, i }) => bulkRowTableRow(row, i)).join('') : emptyRow(6, 'No rows match your search.');
  const cards = el('#bulkRowsCards');
  if (cards) cards.innerHTML = entries.length ? entries.map(({ row, i }) => bulkRowCardHtml(row, i)).join('') : '<p style="color:#6a6a6a;">No rows match your search.</p>';
};

window.toggleBulkErrorDetails = function() {
  bulkErrorDetailsOpen = !bulkErrorDetailsOpen;
  window.renderBulkOrders();
};

window.editBulkRow = function(index) {
  const row = bulkRows[index];
  const modal = el('#bulkRowEditModal');
  if (!row || !modal) return;
  if (el('#bulkEditRowIndex')) el('#bulkEditRowIndex').value = String(index);
  if (el('#bulkEditCustomerName')) el('#bulkEditCustomerName').value = row.customerName || '';
  if (el('#bulkEditCustomerPhone')) el('#bulkEditCustomerPhone').value = row.phoneDigits || '';
  if (el('#bulkEditStreetName')) el('#bulkEditStreetName').value = row.streetName || '';
  if (el('#bulkEditArea')) el('#bulkEditArea').value = row.areaName || '';
  if (el('#bulkEditMapsLink')) el('#bulkEditMapsLink').value = row.mapsLink || '';
  if (el('#bulkEditItemName')) el('#bulkEditItemName').value = row.itemName || '';
  if (el('#bulkEditPackageAmount')) el('#bulkEditPackageAmount').value = Number(row.packageAmount || 0).toFixed(2);
  if (el('#bulkEditPaymentOption')) el('#bulkEditPaymentOption').value = row.paymentOption || 'cod';
  if (el('#bulkEditNotes')) el('#bulkEditNotes').value = row.notes || '';
  modal.classList.add('active');
};

window.closeBulkRowEditModal = function() {
  el('#bulkRowEditModal')?.classList.remove('active');
};

function saveBulkRowEdit(event) {
  event.preventDefault();
  const index = Number(el('#bulkEditRowIndex')?.value);
  const row = bulkRows[index];
  if (!row) return window.closeBulkRowEditModal();
  row.customerName = el('#bulkEditCustomerName')?.value.trim() || '';
  row.phoneDigits = (el('#bulkEditCustomerPhone')?.value || '').replace(/\D/g, '').replace(/^868/, '');
  row.streetName = el('#bulkEditStreetName')?.value.trim() || '';
  row.areaName = el('#bulkEditArea')?.value.trim() || '';
  row.mapsLink = el('#bulkEditMapsLink')?.value.trim() || '';
  row.itemName = el('#bulkEditItemName')?.value.trim() || '';
  row.packageAmount = Number(el('#bulkEditPackageAmount')?.value || 0);
  row.paymentOption = el('#bulkEditPaymentOption')?.value || '';
  row.notes = el('#bulkEditNotes')?.value.trim() || '';
  row.issues = bulkRowIssues(row);
  computeBulkDuplicates(bulkRows);
  window.closeBulkRowEditModal();
  window.renderBulkOrders();
  window.vdNotify('Row Updated', 'Row ' + (row.rowNumber - 1) + ' was updated.', 'success');
}

window.removeBulkRow = function(index) {
  const row = bulkRows[index];
  if (!row) return;
  row.removed = true;
  computeBulkDuplicates(bulkRows);
  window.renderBulkOrders();
};

async function handleBulkOrderFile(file) {
  if (!file) return;
  bulkFileName = file.name || '';
  const text = await file.text();
  const { rows, headerIssue } = parseBulkOrderCsv(text);
  if (headerIssue) {
    bulkRows = [];
    window.vdNotify('Bulk Upload Failed', headerIssue, 'error');
    window.renderBulkOrders();
    return;
  }
  if (!rows.length) {
    bulkRows = [];
    window.vdNotify('Bulk Upload Empty', 'No order rows were found after the header.', 'warning');
    window.renderBulkOrders();
    return;
  }
  bulkRows = rows;
  computeBulkDuplicates(bulkRows);
  bulkTab = 'all';
  bulkSearchText = '';
  bulkErrorDetailsOpen = false;
  if (el('#bulkSearch')) el('#bulkSearch').value = '';
  all('.bulk-tab').forEach(button => button.classList.toggle('active', button.dataset.bulkTab === 'all'));
  window.renderBulkOrders();
}

window.reuploadBulkOrders = function() {
  bulkRows = [];
  bulkFileName = '';
  if (el('#bulkOrderUploadInput')) el('#bulkOrderUploadInput').value = '';
  window.renderBulkOrders();
};

// The actual per-row submission call -- unchanged from the previous
// one-shot import's logic, just extracted so Review and Edit's "Create N
// Orders" button can call it once per valid row after the business has
// had a chance to check (and fix) everything first.
async function submitOneBulkOrder(row) {
  const estimate = await estimateDeliveryZone({
    supabase,
    businessClientId: business.id,
    businessName: business.business_name || '',
    businessSlug: business.slug || '',
    streetName: row.streetName,
    areaName: row.areaName,
    mapsLink: row.mapsLink
  }).catch(error => {
    console.warn('Bulk order estimate failed:', error);
    return { fee: null, rateBand: null, status: 'unknown' };
  });
  const clientFeeSettlement = ['all-online', 'cod-client-delivery'].includes(row.paymentOption) ? 'pay_separately' : null;
  const packageValue = ['cod', 'cod-client-delivery'].includes(row.paymentOption) ? row.packageAmount : 0;
  const orderMoney = calculateOrderMoney({
    paymentOption: row.paymentOption,
    packageValue,
    deliveryFee: estimate?.fee ?? null,
    clientFeeSettlement,
    pickupRequired: false,
    pickupParcelCount: 1,
    pickupFeeSettlement: null
  });
  const requestData = {
    business_client_id: business.id,
    customer_name: row.customerName,
    customer_phone: '868-' + row.phoneDigits,
    delivery_address: [row.streetName, row.areaName].filter(Boolean).join(', ') || row.mapsLink,
    house_number: null,
    street_name: row.streetName || null,
    area_name: row.areaName || null,
    maps_link: row.mapsLink || null,
    latitude: null,
    longitude: null,
    payment_type: paymentMap[row.paymentOption],
    cod_amount: orderMoney.packageValue,
    package_value: orderMoney.packageValue,
    estimated_fee: estimate?.fee ?? null,
    pricing_rate_band: estimate?.rateBand || (estimate?.status === 'remote' ? 'remote' : null),
    quote_status: estimate?.fee === null ? 'required' : 'not_required',
    ...financialRequestFields(orderMoney),
    customer_notes: ['Package: ' + row.itemName + (row.packageAmount ? ' - TTD ' + row.packageAmount.toFixed(2) : ''), row.notes].filter(Boolean).join('\n') || null
  };
  const { error } = await supabase.rpc('submit_delivery_request_v2', { request_data: requestData });
  if (error) throw error;
}

window.createBulkOrders = async function() {
  if (!business?.id) return window.vdNotify('Bulk Orders Not Ready', 'Business account is still loading.', 'warning');
  const validRows = bulkRows.filter(row => !row.removed && !row.issues.length);
  if (!validRows.length) return window.vdNotify('Nothing to Create', 'There are no valid rows to create orders from.', 'warning');

  const createBtn = el('#bulkCreateBtn');
  const originalLabel = createBtn?.innerHTML;
  if (createBtn) { createBtn.disabled = true; createBtn.textContent = 'Creating orders...'; }

  let submitted = 0;
  const failures = [];
  for (const row of validRows) {
    try {
      await submitOneBulkOrder(row);
      submitted += 1;
    } catch (error) {
      failures.push('Row ' + (row.rowNumber - 1) + ': ' + (error.message || 'failed'));
    }
  }

  if (failures.length) {
    window.vdNotify('Some Bulk Orders Failed', submitted + ' created. ' + failures.slice(0, 3).join(' | ') + (failures.length > 3 ? ' | More errors omitted.' : ''), 'warning');
  } else {
    window.vdNotify('Bulk Orders Created', submitted + ' order' + (submitted === 1 ? '' : 's') + ' created.', 'success');
  }

  bulkRows = [];
  bulkFileName = '';
  if (el('#bulkOrderUploadInput')) el('#bulkOrderUploadInput').value = '';
  if (createBtn && originalLabel) createBtn.innerHTML = originalLabel;
  await loadBusinessData();
  window.switchPanel('active');
};

window.downloadBulkOrderTemplate = function() {
  const rows = [
    ['customer_name', 'customer_phone', 'street_name', 'area', 'maps_link', 'item_name', 'package_amount', 'payment_option', 'notes'],
    ['Jane Customer', '555-1234', 'Bamboo Drive', 'Arima', '', 'Fruit basket', '150.00', 'cod', 'Call before delivery'],
    ['Mark Customer', '555-9876', '', '', 'https://maps.app.goo.gl/example', 'Gift box', '225.00', 'pkg-online', 'Package already paid']
  ];
  const csv = rows.map(row => row.map(csvEscape).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'VirtuDrop-Bulk-Order-Template.csv';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
};

window.openBulkOrderFileUpload = function() {
  el('#bulkOrderUploadInput')?.click();
};

function activeReportControls() {
  const activePanel = el('.panel.active') || document;
  return {
    period: activePanel.querySelector('[id$="ReportPeriod"]') || el('#businessReportPeriod'),
    start: activePanel.querySelector('[id$="ReportStart"]') || el('#businessReportStart'),
    end: activePanel.querySelector('[id$="ReportEnd"]') || el('#businessReportEnd'),
    summary: activePanel.querySelector('[id$="ReportSummary"]') || el('#businessReportSummary')
  };
}

function reportDateRange() {
  const controls = activeReportControls();
  const period = controls.period?.value || 'all';
  let start = period === 'all' ? '' : (controls.start?.value || '');
  let end = period === 'all' ? '' : (controls.end?.value || '');
  const now = new Date();
  if (period === 'day' && !start) start = now.toISOString().slice(0, 10);
  if (period === 'week' && !start) {
    const first = new Date(now);
    first.setDate(now.getDate() - now.getDay());
    start = first.toISOString().slice(0, 10);
  }
  if (period === 'month' && !start) start = now.toISOString().slice(0, 7) + '-01';
  if (period === 'year' && !start) start = now.getFullYear() + '-01-01';
  if (period !== 'all' && period !== 'custom' && !end) end = now.toISOString().slice(0, 10);
  return { period, start, end, controls };
}

function showReportError(message) {
  const summary = activeReportControls().summary;
  if (summary) {
    summary.textContent = message;
    summary.style.color = '#8b2020';
  }
  if (window.vdNotify) {
    window.vdNotify('Export Validation', message, 'error');
  } else {
    alert(message);
  }
}

function clearReportError() {
  const summary = activeReportControls().summary;
  if (summary) summary.style.color = '';
}

function validateReportFilters() {
  const { period, start, end, controls } = reportDateRange();
  clearReportError();
  if (period === 'all') {
    if (controls.start) controls.start.value = '';
    if (controls.end) controls.end.value = '';
    return true;
  }
  if (period === 'custom') {
    if (!start || !end) {
      showReportError('For Custom exports, choose both a start date and an end date.');
      return false;
    }
  }
  if (start && end && start > end) {
    showReportError('Start date cannot be after end date.');
    return false;
  }
  return true;
}

function inReportRange(value) {
  const { start, end } = reportDateRange();
  const date = localDate(value);
  if (start && date < start) return false;
  if (end && date > end) return false;
  return true;
}

function filteredReportOrders() {
  return orders.filter(order => inReportRange(order.updated_at || order.created_at));
}

function filteredReportRemittances() {
  return remittanceRecords.filter(record => record.business_client_id === business?.id && inReportRange(record.paid_at || record.created_at));
}

function syncBusinessReportDateInputs() {
  document.querySelectorAll('[id$="ReportPeriod"]').forEach(periodSelect => {
    const prefix = periodSelect.id.replace('ReportPeriod', '');
    const start = document.getElementById(`${prefix}ReportStart`);
    const end = document.getElementById(`${prefix}ReportEnd`);
    const allTime = periodSelect.value === 'all';
    const useDates = !allTime;
    if (start) {
      start.disabled = !useDates;
      start.required = periodSelect.value === 'custom';
      if (allTime) start.value = '';
    }
    if (end) {
      end.disabled = !useDates;
      end.required = periodSelect.value === 'custom';
      if (allTime) end.value = '';
    }
  });
}
window.syncBusinessReportDateInputs = syncBusinessReportDateInputs;

document.addEventListener('change', event => {
  if (event.target?.id?.endsWith('ReportPeriod')) {
    syncBusinessReportDateInputs();
  }
});

window.applyBusinessReportFilters = function() {
  syncBusinessReportDateInputs();
  if (!validateReportFilters()) return;
  const count = filteredReportOrders().length;
  const summary = activeReportControls().summary;
  if (summary) {
    summary.style.color = '';
    summary.textContent = `${count} order${count === 1 ? '' : 's'} match the selected report period.`;
  }
};

function reportMeta(title) {
  const { period, start, end } = reportDateRange();
  return {
    title: `VirtuDrop ${title}`,
    rows: [
      ['Business', business?.business_name || 'Business Client'],
      ['Period', period],
      ['Date Range', period === 'all' ? 'All time' : `${start || 'Start'} to ${end || 'End'}`],
      ['Exported', new Date().toLocaleString('en-TT')]
    ]
  };
}

function ensureXlsxReady() {
  if (window.ExcelJS) return true;
  const message = 'The report export library did not load. Make sure this page has internet access, then hard refresh and try again.';
  const summary = activeReportControls().summary;
  if (summary) {
    summary.textContent = message;
    summary.style.color = '#8b2020';
  }
  if (window.vdNotify) {
    window.vdNotify('Export Not Ready', message, 'error');
  } else {
    alert(message);
  }
  return false;
}

// Report branding -- matches the VirtuDrop_Client_Order_Report.xlsx template
// (dark-green hero title band, mint/white metadata block with the logo
// floating top-right, brand-green column headers, zebra-striped data rows,
// and colour-coded status badges) so every export the business downloads
// looks like one consistent, branded document rather than a plain data dump.
const REPORT_COLORS = {
  dark: 'FF0F2420',
  brandGreen: 'FF1E8F52',
  mint: 'FFEAF5EF',
  white: 'FFFFFFFF',
  titleText: 'FFFFFFFF',
  labelText: 'FF0F2420',
  valueText: 'FF0F2420',
  zebraText: 'FF1A3330'
};

const REPORT_STATUS_BADGES = {
  blue: { bg: 'FFDBEAFE', text: 'FF1E40AF' },
  amber: { bg: 'FFFEF3C7', text: 'FF92400E' },
  green: { bg: 'FFDCFCE7', text: 'FF166534' },
  red: { bg: 'FFFEE2E2', text: 'FF991B1B' }
};

function reportStatusFamily(label) {
  const value = String(label || '').toLowerCase();
  if (['out for delivery', 'assigned'].includes(value)) return 'blue';
  if (['delivered', 'collected', 'paid'].includes(value)) return 'green';
  if (['cancelled', 'failed', 'rejected', 'disputed', 'reversed'].includes(value)) return 'red';
  // Pending / Pending Zone / Confirmed / Rescheduled / Pending Collection /
  // Paid-but-unspecified and anything else not yet one of the three
  // outcomes above all read as "in progress, nothing wrong" -- amber.
  return 'amber';
}

const REPORT_COLUMN_WIDTHS = {
  Order: 16, Date: 13, Created: 13, Batch: 15, Customer: 24, Phone: 15,
  Route: 36, Reference: 26, 'Linked Orders': 30, Method: 16, Status: 16,
  Payment: 17, 'Delivery Fee': 13, 'Collected Amount': 16,
  'Driver Collected': 16, 'Client Payout': 15, 'Gross COD': 14,
  Deductions: 13, 'Net Paid': 13
};

function reportSolidFill(argb) {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

// Cached after the first export so a business that downloads several
// reports in one session only fetches the logo once.
let cachedReportLogoImage = null;
async function reportLogoImage() {
  if (cachedReportLogoImage) return cachedReportLogoImage;
  try {
    const response = await fetch('/virtudrop/assets/logo.png');
    if (!response.ok) return null;
    cachedReportLogoImage = await response.arrayBuffer();
  } catch (error) {
    console.warn('Report logo could not be loaded (exports will omit it):', error);
    cachedReportLogoImage = null;
  }
  return cachedReportLogoImage;
}

// Builds one branded worksheet -- title band, metadata block + logo, header
// row, and zebra/status-coloured data rows -- inside the given workbook.
// `columnTypes[i]` is 'currency', 'status', or omitted for plain text.
async function addBrandedReportSheet(workbook, { sheetName, title, headers, rows, columnTypes = [] }) {
  const { title: fullTitle, rows: metaRows } = reportMeta(title);
  const colCount = headers.length;
  const ws = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 6 }] });
  ws.columns = headers.map(header => ({ width: REPORT_COLUMN_WIDTHS[header] || 16 }));

  ws.getRow(1).height = 36;
  ws.mergeCells(1, 1, 1, Math.min(4, colCount));
  const titleCell = ws.getCell(1, 1);
  titleCell.value = fullTitle;
  titleCell.font = { name: 'Calibri', size: 22, bold: true, color: { argb: REPORT_COLORS.titleText } };
  titleCell.alignment = { vertical: 'middle' };
  for (let col = 1; col <= colCount; col++) {
    ws.getCell(1, col).fill = reportSolidFill(REPORT_COLORS.dark);
  }

  metaRows.forEach(([label, value], index) => {
    const rowNum = 2 + index;
    ws.getRow(rowNum).height = 23;
    for (let col = 1; col <= colCount; col++) {
      ws.getCell(rowNum, col).fill = reportSolidFill(REPORT_COLORS.white);
    }
    const labelCell = ws.getCell(rowNum, 1);
    labelCell.value = label;
    labelCell.font = { bold: true, color: { argb: REPORT_COLORS.labelText } };
    labelCell.fill = reportSolidFill(REPORT_COLORS.mint);
    labelCell.alignment = { vertical: 'middle' };
    if (colCount >= 2) {
      ws.mergeCells(rowNum, 2, rowNum, Math.min(4, colCount));
      const valueCell = ws.getCell(rowNum, 2);
      valueCell.value = value;
      valueCell.font = { color: { argb: REPORT_COLORS.valueText } };
      valueCell.alignment = { vertical: 'middle' };
    }
  });

  const headerRowNum = 6;
  ws.getRow(headerRowNum).height = 34;
  headers.forEach((header, index) => {
    const cell = ws.getCell(headerRowNum, index + 1);
    cell.value = header;
    cell.font = { bold: true, color: { argb: REPORT_COLORS.titleText } };
    cell.fill = reportSolidFill(REPORT_COLORS.brandGreen);
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });

  rows.forEach((rowValues, rowIndex) => {
    const rowNum = headerRowNum + 1 + rowIndex;
    const isZebra = rowIndex % 2 === 0;
    ws.getRow(rowNum).height = 32;
    rowValues.forEach((value, colIndex) => {
      const cell = ws.getCell(rowNum, colIndex + 1);
      cell.value = value;
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      if (columnTypes[colIndex] === 'status') {
        const badge = REPORT_STATUS_BADGES[reportStatusFamily(value)];
        cell.fill = reportSolidFill(badge.bg);
        cell.font = { bold: true, color: { argb: badge.text } };
      } else {
        cell.fill = reportSolidFill(isZebra ? REPORT_COLORS.mint : REPORT_COLORS.white);
        cell.font = { color: { argb: REPORT_COLORS.zebraText } };
        if (columnTypes[colIndex] === 'currency') cell.numFmt = '"$"#,##0.00';
      }
    });
  });

  const logoBuffer = await reportLogoImage();
  if (logoBuffer) {
    const imageId = workbook.addImage({ buffer: logoBuffer, extension: 'png' });
    ws.addImage(imageId, { tl: { col: Math.max(colCount - 2.45, 0.2), row: 1.05 }, ext: { width: 180, height: 90 } });
  }

  return ws;
}

async function downloadWorkbook(workbook, filename) {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function orderExportRows() {
  return filteredReportOrders().map(order => [
    order.order_number,
    order.customer_name,
    order.customer_phone ? formatPhone(order.customer_phone) : '',
    routeText(order),
    paymentLabels[order.payment_type] || order.payment_type,
    Number(order.delivery_fee || 0),
    Number(order.cod_amount || 0),
    statusLabel(order.order_status),
    formatDate(order.created_at)
  ]);
}

function codExportRows() {
  return filteredReportOrders().filter(order => ['cod', 'delivery_only'].includes(order.payment_type)).map(order => [
    order.order_number,
    order.customer_name,
    paymentLabels[order.payment_type] || order.payment_type,
    Number(order.cod_amount || 0),
    Number(order.delivery_fee || 0),
    collectionAmount(order),
    clientPayout(order),
    order.order_status === 'delivered' ? 'Collected' : 'Pending Collection',
    formatDate(order.created_at)
  ]);
}

function remittanceExportRows() {
  return filteredReportRemittances().map(record => [
    formatDate(record.paid_at || record.created_at),
    record.batch_number || '',
    Number(record.gross_amount ?? record.amount ?? 0),
    Number(record.deductions_amount || 0),
    Number(record.net_amount ?? record.amount ?? 0),
    String(record.method || '').replaceAll('_', ' '),
    record.reference || '',
    record.status || 'paid',
    (record.order_numbers || record.order_ids || []).join(', ')
  ]);
}

const ORDER_REPORT_HEADERS = ['Order', 'Customer', 'Phone', 'Route', 'Payment', 'Delivery Fee', 'Collected Amount', 'Status', 'Created'];
const ORDER_REPORT_TYPES = ['text', 'text', 'text', 'text', 'text', 'currency', 'currency', 'status', 'text'];
const COD_REPORT_HEADERS = ['Order', 'Customer', 'Payment', 'Collected Amount', 'Delivery Fee', 'Driver Collected', 'Client Payout', 'Status', 'Created'];
const COD_REPORT_TYPES = ['text', 'text', 'text', 'currency', 'currency', 'currency', 'currency', 'status', 'text'];
const REMIT_REPORT_HEADERS = ['Date', 'Batch', 'Gross COD', 'Deductions', 'Net Paid', 'Method', 'Reference', 'Status', 'Linked Orders'];
const REMIT_REPORT_TYPES = ['text', 'text', 'currency', 'currency', 'currency', 'text', 'text', 'status', 'text'];

window.exportBusinessReport = async function(type) {
  syncBusinessReportDateInputs();
  if (!validateReportFilters()) return;
  if (!ensureXlsxReady()) return;
  const stamp = new Date().toISOString().slice(0, 10);

  try {
    if (type === 'orders') {
      const workbook = new ExcelJS.Workbook();
      await addBrandedReportSheet(workbook, { sheetName: 'Orders', title: 'Order Report', headers: ORDER_REPORT_HEADERS, rows: orderExportRows(), columnTypes: ORDER_REPORT_TYPES });
      await downloadWorkbook(workbook, `VirtuDrop-Orders-${stamp}.xlsx`);
      return;
    }
    if (type === 'cod') {
      const workbook = new ExcelJS.Workbook();
      await addBrandedReportSheet(workbook, { sheetName: 'COD', title: 'COD Report', headers: COD_REPORT_HEADERS, rows: codExportRows(), columnTypes: COD_REPORT_TYPES });
      await downloadWorkbook(workbook, `VirtuDrop-COD-${stamp}.xlsx`);
      return;
    }
    if (type === 'remittance') {
      const workbook = new ExcelJS.Workbook();
      await addBrandedReportSheet(workbook, { sheetName: 'Remittance', title: 'Remittance Report', headers: REMIT_REPORT_HEADERS, rows: remittanceExportRows(), columnTypes: REMIT_REPORT_TYPES });
      await downloadWorkbook(workbook, `VirtuDrop-Remittance-${stamp}.xlsx`);
      return;
    }

    const workbook = new ExcelJS.Workbook();
    await addBrandedReportSheet(workbook, { sheetName: 'Orders', title: 'Order Report', headers: ORDER_REPORT_HEADERS, rows: orderExportRows(), columnTypes: ORDER_REPORT_TYPES });
    await addBrandedReportSheet(workbook, { sheetName: 'COD', title: 'COD Report', headers: COD_REPORT_HEADERS, rows: codExportRows(), columnTypes: COD_REPORT_TYPES });
    await addBrandedReportSheet(workbook, { sheetName: 'Remittance', title: 'Remittance Report', headers: REMIT_REPORT_HEADERS, rows: remittanceExportRows(), columnTypes: REMIT_REPORT_TYPES });
    await downloadWorkbook(workbook, `VirtuDrop-All-Data-${stamp}.xlsx`);
  } catch (error) {
    console.error('Report export failed:', error);
    const message = 'This report could not be exported. Please try again.';
    const summary = activeReportControls().summary;
    if (summary) {
      summary.textContent = message;
      summary.style.color = '#8b2020';
    }
    window.vdNotify?.('Export Failed', message, 'error');
  }
};

function renderDashboardSection(name, renderer) {
  try {
    renderer();
  } catch (error) {
    console.warn(name + ' render failed:', error);
  }
}

function renderAll() {
  renderDashboardSection('Overview', renderOverview);
  renderDashboardSection('Active deliveries', renderActive);
  renderDashboardSection('History', renderHistory);
  renderDashboardSection('COD records', renderCod);
  renderDashboardSection('Failed deliveries', renderFailed);
  renderDashboardSection('Notifications', renderNotifications);
  renderDashboardSection('Settings', renderSettings);
  renderDashboardSection('Delivery links', renderDeliveryLink);
  renderDashboardSection('Catalog', renderCatalog);
  renderDashboardSection('YD Harvest price and zone', setupYdPriceZone);
  renderDashboardSection('Order catalog selector', renderOrderCatalogSelector);
  renderDashboardSection('Link catalog selector', renderLinkCatalogSelector);
  updateNotificationBadge();
  updateNavBadges();
  window.vdUpdateScrollJumpVisibility?.();
}

async function safeDataRequest(label, requestPromise, fallbackData = []) {
  try {
    const result = await requestPromise;
    if (result?.error) {
      console.warn(label + ' could not load:', result.error);
      return { data: fallbackData, error: result.error };
    }
    return { data: result?.data ?? fallbackData, error: null };
  } catch (error) {
    console.warn(label + ' could not load:', error);
    return { data: fallbackData, error };
  }
}

async function loadDeliveryLinkDraftRows() {
  const fullSelect = 'id, business_client_id, link_token, status, item_name, package_amount, item_notes, payment_option, client_fee_settlement, internal_notes, expires_at, customer_name, customer_phone, house_number, street_name, area_name, maps_link, latitude, longitude, delivery_notes, customer_completed_at, submitted_order_id, submitted_at, created_at, updated_at';
  const fallbackSelect = 'id, business_client_id, link_token, status, item_name, package_amount, item_notes, payment_option, internal_notes, expires_at, customer_name, customer_phone, street_name, area_name, maps_link, delivery_notes, customer_completed_at, submitted_order_id, submitted_at, created_at, updated_at';
  let result = await supabase
    .from('business_delivery_link_drafts')
    .select(fullSelect)
    .eq('business_client_id', business.id)
    .order('created_at', { ascending: false });
  if (result.error && /client_fee_settlement|house_number|latitude|longitude|schema cache/i.test(result.error.message || '')) {
    console.warn('Delivery link draft query used fallback columns:', result.error);
    result = await supabase
      .from('business_delivery_link_drafts')
      .select(fallbackSelect)
      .eq('business_client_id', business.id)
      .order('created_at', { ascending: false });
  }
  return result;
}

async function loadBusinessData() {
  const { data: authData } = await supabase.auth.getUser();
  currentUser = authData?.user;
  if (!currentUser) {
    showLoggedOutGate();
    return;
  }

  const { data: profileData, error: profileError } = await supabase
    .from('profiles')
    .select('id, role, first_name, last_name, phone, status, active_view')
    .eq('id', currentUser.id)
    .single();

  if (profileError || profileData?.role !== 'business' || profileData?.status !== 'active') {
    await supabase.auth.signOut();
    window.vdNotify('Account Not Active', 'Your business account is not active. Please contact VirtuDrop.', 'warning');
    window.location.href = 'auth.html';
    return;
  }

  profile = profileData;

  const { data: businessData, error: businessError } = await supabase
    .from('business_clients')
    .select('id, business_name, business_type, slug, status, contact_name, phone, email, default_pickup_street_name, default_pickup_area_name, default_pickup_maps_link, default_pickup_hours, remittance_frequency')
    .eq('profile_id', currentUser.id)
    .single();

  if (businessError || !businessData) {
    throw businessError || new Error('Business profile not found.');
  }

  business = businessData;
  renderSidebarAccount();

  // Most business accounts never have a drivers row. The rare one that also
  // covers deliveries (owner fill-in coverage) does -- currently only YD
  // Harvest -- and only that account should see the driver-view switch.
  // Scoped to both an active driver row AND the YD Harvest identity so this
  // never lights up for some other business client that happens to pick up
  // a driver row later on.
  const driverTabNav = document.getElementById('driverTabNavItem');
  if (driverTabNav && isYdHarvestIdentity(business)) {
    supabase
      .from('drivers')
      .select('id, status')
      .eq('profile_id', currentUser.id)
      .eq('status', 'active')
      .maybeSingle()
      .then(({ data }) => {
        driverTabNav.style.display = data ? '' : 'none';
        if (data && profile.active_view === 'driver') {
          // This account last switched to the driver view -- send it
          // straight there instead of showing the client dashboard first.
          window.location.replace('driver-dashboard.html');
        }
      })
      .catch(error => console.warn('Driver tab visibility check failed:', error));
  }

  // Scanner mode: only accounts with the scanner switched on (currently YD Harvest)
  // get the toggle. It swaps the main area between the dashboard and the scanner page.
  window.vdScannerBack = function() { window.switchPanel('overview'); };
  window.vdToggleScannerMode = function() {
    const onScanner = document.getElementById('panel-scanner')?.classList.contains('active');
    window.switchPanel(onScanner ? 'overview' : 'scanner');
  };
  window.vdOnPanelChange = function(id) {
    const item = document.getElementById('scannerNavItem');
    const label = document.getElementById('scannerNavLabel');
    const frame = document.getElementById('scannerFrame');
    const on = id === 'scanner';
    if (item) item.classList.toggle('active', on);
    if (label) label.textContent = on ? 'Back to dashboard' : 'Scanner mode';
    if (!frame) return;
    if (on) {
      if (!frame.getAttribute('src')) frame.setAttribute('src', 'business-scanner.html');
      else { try { frame.contentWindow?.refreshScanSummary?.(false); } catch (error) { /* page still loading */ } }
    } else {
      try { frame.contentWindow?.stopScannerCamera?.(); } catch (error) { /* page not loaded */ }
    }
  };
  supabase.rpc('business_scanner_access')
    .then(({ data }) => {
      const item = document.getElementById('scannerNavItem');
      if (item) item.style.display = data === true ? '' : 'none';
    })
    .catch(error => console.warn('Scanner access check failed:', error));

  window.vdSwitchToDriverView = async function() {
    try {
      await supabase.rpc('set_dashboard_view_preference', { p_view: 'driver' });
    } catch (error) {
      console.warn('Could not persist driver view preference:', error);
    }
    window.location.href = 'driver-dashboard.html';
  };

  renderAll();

  const orderResult = await safeDataRequest('Business orders', supabase
    .from('orders')
    .select('id, order_number, external_item_number, financial_model_version, customer_name, customer_phone, delivery_address, house_number, street_name, area_name, maps_link, latitude, longitude, location_resolved_address, payment_type, payment_arrangement, delivery_fee_payer, client_fee_settlement, cod_amount, package_value, estimated_fee, delivery_fee, pricing_rate_band, customer_amount_due, driver_amount_to_collect, client_amount_due, client_remittance_amount, remittance_gross_amount, remittance_deductions_amount, remittance_net_amount, remittance_paid_amount, remittance_batch_id, pickup_required, pickup_parcel_count, pickup_fee, pickup_fee_settlement, pickup_contact_name, pickup_contact_phone, pickup_business_name, pickup_street_name, pickup_area_name, pickup_maps_link, pickup_latitude, pickup_longitude, pickup_address, pickup_window, pickup_instructions, pickup_scheduled_date, pickup_scheduled_window, pickup_picked_up_at, pickup_arrived_hub_at, pickup_cancelled_at, pickup_cancellation_reason, label_print_requested, label_print_fee, parcel_status, parcel_received_at, checked_in_parcel_count, parcel_weight_lbs, parcel_condition, parcel_checkin_notes, pickup_status, payment_status, remittance_status, scheduled_delivery_date, delivery_outcome, delivery_attempt_count, last_delivery_attempt_at, delivery_outcome_notes, redelivery_requested_date, delivery_proof_confirmed_at, delivery_return_required, delivery_returned_hub_at, delivery_collection_method, delivery_collected_amount, redelivery_status, redelivery_fee, redelivery_fee_payer, redelivery_fee_settlement, redelivery_scheduled_at, redelivery_notes, redelivery_request_status, redelivery_requested_at, redelivery_request_date, redelivery_request_note, redelivery_request_fee, return_disposition, holding_type, hold_until, return_to_client_status, return_to_client_fee, return_to_client_settlement, return_to_client_requested_at, return_to_client_completed_at, return_management_notes, zone_status, order_status, tracking_token, customer_notes, driver_notes, admin_notes, rejection_reason, payment_confirmed_at, created_at, updated_at')
    .eq('business_client_id', business.id)
    .order('created_at', { ascending: false }));
  orders = orderResult.data || [];
  if (orderResult.error) window.vdNotify?.('Orders Not Loaded', orderResult.error.message || 'Orders could not load, but catalog and delivery links will still display.', 'warning');
  renderAll();

  const [remitResult, catalogResult, draftResult, draftItemResult, notifResult] = await Promise.all([
    safeDataRequest('Business remittance records', supabase.rpc('business_list_my_remittances')),
    safeDataRequest('Business catalog', supabase
      .from('business_catalog_items')
      .select('id, business_client_id, item_name, item_cost, additional_notes, active, created_at, updated_at')
      .eq('business_client_id', business.id)
      .order('item_name', { ascending: true })),
    safeDataRequest('Delivery link drafts', loadDeliveryLinkDraftRows()),
    safeDataRequest('Delivery link draft items', supabase
      .from('business_delivery_link_draft_items')
      .select('id, draft_id, catalog_item_id, item_name_snapshot, item_cost_snapshot, quantity, additional_notes_snapshot, created_at')),
    safeDataRequest('Notifications', supabase
      .from('notifications')
      .select('id, order_id, type, message, read, created_at')
      .eq('profile_id', profile.id)
      .order('created_at', { ascending: false })
      .limit(100))
  ]);

  remittanceRecords = remitResult.data || [];
  catalogItems = catalogResult.data || [];
  deliveryLinkDrafts = draftResult.data || [];
  deliveryLinkDraftItems = draftItemResult.data || [];
  notifications = notifResult.data || [];
  renderAll();
  syncBusinessReportDateInputs();
  fillPinnedAddresses();
}

function getLocationPayload() {
  const gpsResult = el('#gpsResult');

  const mapsLink =
    el('#mapsLink')?.value.trim() || '';

  const addressBelongsToMapsLink =
    !mapsLink ||
    gpsResult?.dataset.resolvedMapsLink === mapsLink;

  const houseNumber =
    addressBelongsToMapsLink
      ? el('#houseNum')?.value.trim() || ''
      : '';

  const streetName =
    addressBelongsToMapsLink
      ? el('#streetName')?.value.trim() || ''
      : '';

  const areaName =
    addressBelongsToMapsLink
      ? el('#areaName')?.value.trim() || ''
      : '';

  const hasGps = Boolean(
    gpsResult?.dataset.lat &&
    gpsResult?.dataset.lng
  );

  const completedAddress = [
    houseNumber,
    streetName,
    areaName
  ].filter(Boolean).join(', ');

  return {
    delivery_address:
      completedAddress ||
      mapsLink ||
      (
        hasGps
          ? 'GPS location captured by business'
          : ''
      ),

    house_number:
      houseNumber || null,

    street_name:
      streetName || null,

    area_name:
      areaName || null,

    /*
     * Keep the original Google Maps link.
     */
    maps_link:
      mapsLink || null,

    /*
     * Keep the resolved coordinates.
     */
    latitude:
      hasGps
        ? Number(gpsResult.dataset.lat)
        : null,

    longitude:
      hasGps
        ? Number(gpsResult.dataset.lng)
        : null
  };
}

function clearOrderValidation() {
  all('#orderForm .input').forEach(input => input.classList.remove('has-error'));
}

function markOrderInvalid(selector) {
  el(selector)?.classList.add('has-error');
}

function isValidMapsLink(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && /(^|\.)google\.[a-z.]+$|(^|\.)goo\.gl$|(^|\.)maps\.app\.goo\.gl$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function validateOrderForm(payload, raw) {
  clearOrderValidation();
  const issues = [];

  if ((payload.customer_name || '').trim().length < 2) {
    markOrderInvalid('#recipientName');
    issues.push('Enter the customer name.');
  }

  if ((raw.phoneDigits || '').length !== 7) {
    markOrderInvalid('#recipientPhone');
    issues.push('Enter a valid 7-digit customer phone number.');
  }

  if ((raw.packageDescription || '').length < 2) {
    markOrderInvalid('#packageDesc');
    issues.push('Enter the package description.');
  }

  if ((raw.packageDescription || '').length > 200) {
    markOrderInvalid('#packageDesc');
    issues.push('Keep the package description under 200 characters.');
  }

  if (!raw.paymentValue) {
    markOrderInvalid('#paymentType');
    issues.push('Select the payment type.');
  }

  const hasManualDeliveryAddress = Boolean(
    (payload.street_name || '').trim() ||
    (payload.area_name || '').trim()
  );
  const shouldValidateManualAddress =
    activeLocTab === 'manual' ||
    manualLocationMode ||
    hasManualDeliveryAddress;

  if (shouldValidateManualAddress) {
    if ((payload.street_name || '').trim().length < 3) {
      markOrderInvalid('#streetName');
      issues.push('Enter the street or building name.');
    }
    if ((payload.area_name || '').trim().length < 2) {
      markOrderInvalid('#areaName');
      issues.push('Enter the delivery area.');
    }
    const addressError = validateManualAddress(payload.street_name, payload.area_name);
    if (addressError) {
      markOrderInvalid('#streetName');
      issues.push(addressError);
    }
  } else if (!payload.maps_link && !payload.latitude) {
    markOrderInvalid('#mapsLink');
    issues.push('Paste a Google Maps link, use current location, or enter the address manually.');
  } else if (payload.maps_link && !isValidMapsLink(payload.maps_link)) {
    markOrderInvalid('#mapsLink');
    issues.push('Paste a valid Google Maps link.');
  }

  if (['cod', 'cod-client-delivery'].includes(raw.paymentValue) && (!Number.isFinite(Number(payload.cod_amount)) || Number(payload.cod_amount) <= 0)) {
    markOrderInvalid('#codAmount');
    issues.push('Enter the COD amount the driver should collect.');
  }

  if (['all-online', 'cod-client-delivery'].includes(raw.paymentValue) && !raw.clientFeeSettlement) {
    markOrderInvalid('#clientFeeSettlement');
    issues.push('Choose whether the delivery fee will be deducted from remittance or paid separately.');
  }

  if (raw.pickupRequired) {
    if ((raw.pickupContactName || '').length < 2) issues.push('Enter the pickup contact name.');
    if ((raw.pickupPhoneDigits || '').length < 7) issues.push('Enter a valid pickup contact number.');
    const hasPickupManual = Boolean(raw.pickupStreetName && raw.pickupAreaName);
    const hasPickupPin = Boolean(raw.pickupMapsLink || raw.pickupHasGps);
    if (!hasPickupManual && !hasPickupPin) issues.push('Enter pickup street and area, paste a pickup Google Maps link, or use current location for pickup.');
    if (raw.pickupMapsLink && !isValidMapsLink(raw.pickupMapsLink)) issues.push('Paste a valid pickup Google Maps link.');
    if (hasPickupManual) {
      const pickupLocationError = validatePickupLocation(raw.pickupStreetName, raw.pickupAreaName);
      if (pickupLocationError) issues.push(pickupLocationError);
    }
    if ((raw.pickupWindow || '').length < 3) issues.push('Enter the available pickup window.');
    if (!Number.isInteger(raw.pickupParcelCount) || raw.pickupParcelCount < 1) issues.push('Enter a valid number of parcels for pickup.');
    if (raw.pickupParcelCount < 5 && !raw.pickupFeeSettlement) issues.push('Choose how the pickup fee will be paid.');
  }

  if ((raw.specialNotes || '').length > 500) {
    markOrderInvalid('#specialNotes');
    issues.push('Keep special instructions under 500 characters.');
  }

  if (issues.length) {
    document.querySelector('#orderForm .has-error')?.closest('.form-group')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return issues[0];
  }

  return '';
}

async function createDeliveryLinkDraft(event) {
  event.preventDefault();
  if (!business?.id) return window.vdNotify('Link Not Ready', 'Business account is still loading.', 'warning');
  const selected = selectedLinkCatalogItems();
  const manualItem = el('#linkManualItemName')?.value.trim() || '';
  const manualAmount = Number(el('#linkPackageAmount')?.value || 0);
  const catalogName = selected.map(entry => entry.item.item_name + (entry.quantity > 1 ? ' x' + entry.quantity : '')).join(', ');
  const itemName = [catalogName, manualItem].filter(Boolean).join(', ');
  const packageAmount = (Number.isFinite(manualAmount) ? manualAmount : NaN) + linkCatalogTotal();
  const paymentOption = el('#linkPaymentOption')?.value || '';
  const itemNotes = el('#linkItemNotes')?.value.trim() || null;
  const internalNotes = el('#linkInternalNotes')?.value.trim() || null;
  if (!itemName) return window.vdNotify('Link Not Created', 'Enter item/package details or select catalog items.', 'warning');
  if (!Number.isFinite(packageAmount) || packageAmount < 0) return window.vdNotify('Link Not Created', 'Enter a valid package amount.', 'warning');
  if (!paymentOption) return window.vdNotify('Link Not Created', 'Select the payment arrangement.', 'warning');
  const clientFeeSettlement = ['all-online', 'cod-client-delivery'].includes(paymentOption) ? 'pay_separately' : null;
  const { data, error } = await supabase
    .from('business_delivery_link_drafts')
    .insert({
      business_client_id: business.id,
      item_name: itemName,
      package_amount: packageAmount,
      item_notes: itemNotes,
      payment_option: paymentOption,
      client_fee_settlement: clientFeeSettlement,
      internal_notes: internalNotes,
      status: 'draft_created'
    })
    .select('id, link_token')
    .single();
  if (error) return window.vdNotify('Link Not Created', error.message || 'Could not create delivery link.', 'error');
  if (selected.length) {
    const itemRows = selected.map(entry => ({
      draft_id: data.id,
      catalog_item_id: entry.item.id,
      item_name_snapshot: entry.item.item_name,
      item_cost_snapshot: entry.item.item_cost,
      quantity: entry.quantity,
      additional_notes_snapshot: entry.item.additional_notes || null
    }));
    const { error: itemError } = await supabase.from('business_delivery_link_draft_items').insert(itemRows);
    if (itemError) window.vdNotify('Link Created, Items Not Saved', itemError.message || 'Catalog item snapshots could not be saved.', 'warning');
  }
  resetDeliveryLinkDraftForm();
  window.closeDeliveryLinkModal();
  await loadBusinessData();
  window.switchPanel('delivery-link');
  window.vdNotify('Delivery Link Created', 'Link copied to your list. Use Copy to send it to the customer.', 'success');
}

window.copyDraftDeliveryLink = async function(draftId) {
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return;
  const link = deliveryDraftLink(draft.link_token);
  try {
    await navigator.clipboard.writeText(link);
    window.vdNotify('Link Copied', 'Delivery link copied to clipboard.', 'success');
  } catch {
    window.prompt('Copy delivery link:', link);
  }
};

window.sendDraftDeliveryLinkWhatsApp = function(draftId) {
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return;
  const link = deliveryDraftLink(draft.link_token);
  const message = 'Please complete your delivery details for ' + (business?.business_name || 'this order') + ': ' + link;
  window.open('https://wa.me/?text=' + encodeURIComponent(message), '_blank');
};

window.cancelDraftDeliveryLink = async function(draftId) {
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return;
  if (!window.confirm('Cancel this delivery link? The customer will no longer be able to submit it.')) return;
  const { error } = await supabase
    .from('business_delivery_link_drafts')
    .update({ status: 'cancelled' })
    .eq('id', draftId)
    .eq('business_client_id', business.id);
  if (error) return window.vdNotify('Link Not Cancelled', error.message || 'Could not cancel delivery link.', 'error');
  await loadBusinessData();
  window.switchPanel('delivery-link');
  window.vdNotify('Link Cancelled', 'The delivery link was cancelled.', 'success');
};

function deliveryLinkPaymentLabel(option) {
  return {
    cod: 'Customer pays package and delivery',
    'pkg-online': 'Customer already paid package; customer pays delivery',
    'cod-client-delivery': 'Customer pays package only; business pays delivery',
    'all-online': 'Business pays delivery/all online'
  }[option] || option || 'Not selected';
}

function draftItemsFor(draftId) {
  return deliveryLinkDraftItems
    .filter(item => item.draft_id === draftId)
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
}

function deliveryLinkEstimateInput(draft) {
  const hasManualAddress = Boolean(draft.street_name || draft.area_name);
  return {
    supabase,
    businessClientId: business?.id || draft.business_client_id || null,
    businessName: business?.business_name || '',
    businessSlug: business?.slug || '',
    houseNumber: hasManualAddress ? draft.house_number || '' : '',
    streetName: hasManualAddress ? draft.street_name || '' : '',
    areaName: hasManualAddress ? draft.area_name || '' : '',
    mapsLink: !hasManualAddress ? draft.maps_link || '' : '',
    latitude: !hasManualAddress && Number.isFinite(Number(draft.latitude)) ? Number(draft.latitude) : null,
    longitude: !hasManualAddress && Number.isFinite(Number(draft.longitude)) ? Number(draft.longitude) : null
  };
}

function deliveryLinkLocationPayload(draft) {
  const address = [draft.house_number, draft.street_name, draft.area_name].filter(Boolean).join(', ');
  const hasGps = Number.isFinite(Number(draft.latitude)) && Number.isFinite(Number(draft.longitude));
  return {
    delivery_address: address || draft.maps_link || (hasGps ? 'GPS location submitted by customer' : ''),
    house_number: draft.house_number || null,
    street_name: draft.street_name || null,
    area_name: draft.area_name || null,
    maps_link: draft.maps_link || null,
    latitude: hasGps ? Number(draft.latitude) : null,
    longitude: hasGps ? Number(draft.longitude) : null
  };
}

function deliveryLinkDraftFromReviewForm(originalDraft) {
  const phoneDigits = el('#reviewCustomerPhone')?.value.replace(/\D/g, '') || '';
  const mapsLink = el('#reviewMapsLink')?.value.trim() || '';
  const paymentOption = el('#reviewPaymentOption')?.value || originalDraft.payment_option;
  return {
    ...originalDraft,
    customer_name: el('#reviewCustomerName')?.value.trim() || '',
    customer_phone: phoneDigits.length === 7 ? '868-' + phoneDigits : el('#reviewCustomerPhone')?.value.trim() || '',
    house_number: el('#reviewHouseNumber')?.value.trim() || null,
    street_name: el('#reviewStreetName')?.value.trim() || null,
    area_name: el('#reviewAreaName')?.value.trim() || null,
    maps_link: mapsLink || null,
    latitude: originalDraft.latitude ?? null,
    longitude: originalDraft.longitude ?? null,
    payment_option: paymentOption,
    package_amount: Number(el('#reviewPackageAmount')?.value || 0),
    client_fee_settlement: ['all-online', 'cod-client-delivery'].includes(paymentOption) ? el('#reviewClientFeeSettlement')?.value || 'pay_separately' : null,
    delivery_notes: el('#reviewDeliveryNotes')?.value.trim() || null,
    item_notes: el('#reviewItemNotes')?.value.trim() || originalDraft.item_notes || null,
    item_name: el('#reviewItemName')?.value.trim() || originalDraft.item_name || 'Delivery link item'
  };
}

function validateDeliveryLinkReviewDraft(draft) {
  if (!draft.customer_name || draft.customer_name.length < 2) return 'Enter the customer name.';
  if (String(draft.customer_phone || '').replace(/\D/g, '').length < 7) return 'Enter a valid customer phone number.';
  if (!draft.item_name || draft.item_name.length < 2) return 'Enter item/package details.';
  if (!Number.isFinite(Number(draft.package_amount)) || Number(draft.package_amount) < 0) return 'Enter a valid package amount.';
  if (!draft.payment_option) return 'Select the payment arrangement.';
  const estimateInput = deliveryLinkEstimateInput(draft);
  if (!hasEstimateLocation(estimateInput)) return 'Enter a street and area, Google Maps link, or GPS coordinates.';
  return '';
}

function deliveryLinkDraftUpdatePayload(draft) {
  return {
    item_name: draft.item_name,
    package_amount: draft.package_amount,
    item_notes: draft.item_notes || null,
    payment_option: draft.payment_option,
    client_fee_settlement: draft.client_fee_settlement || null,
    customer_name: draft.customer_name,
    customer_phone: draft.customer_phone,
    house_number: draft.house_number || null,
    street_name: draft.street_name || null,
    area_name: draft.area_name || null,
    maps_link: draft.maps_link || null,
    delivery_notes: draft.delivery_notes || null
  };
}

async function persistDeliveryLinkReviewDraft(originalDraft, options = {}) {
  const reviewedDraft = deliveryLinkDraftFromReviewForm(originalDraft);
  const validation = validateDeliveryLinkReviewDraft(reviewedDraft);
  if (validation) throw new Error(validation);
  const { error } = await supabase
    .from('business_delivery_link_drafts')
    .update(deliveryLinkDraftUpdatePayload(reviewedDraft))
    .eq('id', originalDraft.id)
    .eq('business_client_id', business.id)
    .eq('status', 'customer_completed');
  if (error) throw error;
  const index = deliveryLinkDrafts.findIndex(item => item.id === originalDraft.id);
  if (index !== -1) deliveryLinkDrafts[index] = { ...deliveryLinkDrafts[index], ...deliveryLinkDraftUpdatePayload(reviewedDraft) };
  renderDeliveryLink();
  if (options.notify !== false) window.vdNotify('Review Saved', 'The delivery link review changes were saved.', 'success');
  return deliveryLinkDrafts[index] || reviewedDraft;
}

window.saveDeliveryLinkReviewChanges = async function(draftId) {
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return;
  const button = el('#saveDeliveryLinkReviewBtn');
  const originalText = button?.textContent || 'Save Review Changes';
  if (button) {
    button.disabled = true;
    button.textContent = 'Saving...';
  }
  try {
    const savedDraft = await persistDeliveryLinkReviewDraft(draft);
    await refreshDeliveryLinkReviewEstimate(savedDraft);
  } catch (error) {
    window.vdNotify('Review Not Saved', error.message || 'Could not save review changes.', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
};

async function refreshDeliveryLinkReviewEstimate(originalDraft) {
  const body = el('#deliveryLinkReviewEstimate');
  const submitBtn = el('#submitDeliveryLinkOrderBtn');
  if (!body) return null;
  const draft = deliveryLinkDraftFromReviewForm(originalDraft);
  const validation = validateDeliveryLinkReviewDraft(draft);
  if (validation) {
    body.innerHTML = '<div style="padding:0.85rem; background:#fff8f0; border:1px solid #f3d7b6; border-radius:8px; color:#7a4a1a;">' + escapeHtml(validation) + '</div>';
    if (submitBtn) submitBtn.disabled = true;
    return null;
  }
  body.innerHTML = '<div style="padding:0.85rem; color:#6a6a6a;">Calculating estimate...</div>';
  if (submitBtn) submitBtn.disabled = true;
  const built = await buildDeliveryLinkOrderPayload(draft);
  const rows = deliveryLinkReviewRows({ draft, estimate: built.estimate, money: built.money });
  body.innerHTML = '<div style="background:#122C2A; border-radius:12px; padding:1rem;"><div style="display:flex; justify-content:space-between; gap:0.8rem; align-items:center; margin-bottom:0.75rem; flex-wrap:wrap;"><span style="font-size:0.74rem; font-weight:800; text-transform:uppercase; letter-spacing:0.08em; color:rgba(255,255,255,0.52);">Estimate Calculator</span><span style="color:#6FD39A; font-size:1.35rem; font-weight:850;">' + escapeHtml(built.estimate?.fee !== null && built.estimate?.fee !== undefined ? moneyLabel(built.estimate.fee) : 'Quote Required') + '</span></div><div style="display:flex; flex-direction:column; gap:0.28rem;">' + rows.map(([key, value]) => '<div style="display:flex; justify-content:space-between; gap:1rem; border-top:1px solid rgba(255,255,255,0.08); padding-top:0.28rem; font-size:0.84rem;"><span style="color:rgba(255,255,255,0.55);">' + escapeHtml(key) + '</span><span style="color:#ffffff; font-weight:700; text-align:right; overflow-wrap:anywhere;">' + escapeHtml(value) + '</span></div>').join('') + '</div></div>';
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.onclick = () => submitDeliveryLinkAsOrder(originalDraft.id, built.requestData, draft);
  }
  return built;
}

window.refreshDeliveryLinkReviewEstimate = refreshDeliveryLinkReviewEstimate;

function deliveryLinkReviewRows({ draft, estimate, money }) {
  const rows = [
    ['Customer', draft.customer_name || '-'],
    ['Phone', draft.customer_phone ? formatPhone(draft.customer_phone) : '-'],
    ['Address', deliveryLinkLocationPayload(draft).delivery_address || '-'],
    ['Payment', deliveryLinkPaymentLabel(draft.payment_option)],
    ['Package Amount', moneyLabel(draft.package_amount)],
    ['Estimated Delivery Fee', estimate?.fee !== null && estimate?.fee !== undefined ? moneyLabel(estimate.fee) : 'Quote required'],
    ['Customer Pays', moneyLabel(money.customerAmountDue)],
    ['Driver Collects', moneyLabel(money.driverAmountToCollect)],
    ['Business Amount Due', moneyLabel(money.clientAmountDue)],
    ['Remittance Estimate', moneyLabel(money.clientRemittanceAmount)]
  ];
  if (estimate?.zoneCode) rows.splice(5, 0, ['Zone', estimate.zoneName + ' - ' + estimate.region]);
  if (estimate?.businessRateApplied) rows.splice(6, 0, ['Business Rate', estimate.businessRateNote || 'Matched business rate']);
  return rows;
}

function ensureDeliveryLinkReviewModal() {
  let overlay = el('#deliveryLinkReviewOverlay');
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.id = 'deliveryLinkReviewOverlay';
  overlay.style.cssText = 'position:fixed; inset:0; z-index:9998; display:none; align-items:center; justify-content:center; padding:1.2rem; background:rgba(13,43,40,0.62);';
  overlay.innerHTML = '<div style="width:min(760px,100%); max-height:90vh; overflow:auto; background:#ffffff; border-radius:14px; box-shadow:0 18px 45px rgba(13,43,40,0.22); padding:1.4rem; border-top:4px solid #1F8F52;">'
    + '<div style="display:flex; justify-content:space-between; gap:1rem; align-items:flex-start; margin-bottom:1rem;"><div><div style="font-size:0.78rem; color:#1F8F52; font-weight:800; text-transform:uppercase; letter-spacing:0.08em;">Pending Review</div><h2 style="margin:0.2rem 0 0; font-size:1.35rem; color:#122C2A;">Delivery Link Submission</h2></div><button type="button" class="btn btn-ghost" style="padding:0.45rem 0.65rem;" onclick="closeDeliveryLinkReview()">Close</button></div>'
    + '<div id="deliveryLinkReviewBody" style="display:flex; flex-direction:column; gap:0.85rem;"></div>'
    + '<div style="display:flex; justify-content:flex-end; gap:0.65rem; flex-wrap:wrap; margin-top:1.1rem;"><button type="button" class="btn btn-ghost" onclick="closeDeliveryLinkReview()">Cancel</button><button type="button" class="btn btn-ghost" id="saveDeliveryLinkReviewBtn">Save Review Changes</button><button type="button" class="btn btn-primary" id="submitDeliveryLinkOrderBtn">Submit As Order</button></div>'
    + '</div>';
  overlay.addEventListener('click', event => {
    if (event.target === overlay) closeDeliveryLinkReview();
  });
  document.body.appendChild(overlay);
  return overlay;
}

window.closeDeliveryLinkReview = function() {
  const overlay = el('#deliveryLinkReviewOverlay');
  if (overlay) overlay.style.display = 'none';
};

async function buildDeliveryLinkOrderPayload(draft) {
  const estimateInput = deliveryLinkEstimateInput(draft);
  if (!hasEstimateLocation(estimateInput)) throw new Error('Customer delivery location is missing. Ask the customer to complete the link again or create a new link.');
  const estimate = await withTimeout(estimateDeliveryZone(estimateInput), 16000, {
    status: 'unknown',
    fee: null,
    zoneCode: '',
    zoneName: '',
    region: '',
    matchedArea: '',
    sourceText: '',
    resolvedAddress: null,
    label: 'Location could not be identified',
    message: 'Location lookup timed out. Try again or enter the address manually.',
    debug: { source: 'timeout', hasCoordinates: false, addressFound: false, zonesLoaded: false }
  });
  const clientFeeSettlement = ['all-online', 'cod-client-delivery'].includes(draft.payment_option)
    ? draft.client_fee_settlement || 'pay_separately'
    : null;
  const money = calculateOrderMoney({
    paymentOption: draft.payment_option,
    packageValue: draft.payment_option === 'cod' || draft.payment_option === 'cod-client-delivery' ? Number(draft.package_amount || 0) : 0,
    deliveryFee: estimate?.fee ?? null,
    clientFeeSettlement,
    pickupRequired: false,
    pickupParcelCount: 1,
    pickupFeeSettlement: null
  });
  const requestData = {
    business_client_id: business.id,
    customer_name: draft.customer_name || '',
    customer_phone: draft.customer_phone || '',
    ...deliveryLinkLocationPayload(draft),
    payment_type: paymentMap[draft.payment_option] || '',
    cod_amount: money.packageValue,
    package_value: money.packageValue,
    estimated_fee: estimate?.fee ?? null,
    pricing_rate_band: estimate?.rateBand || (estimate?.status === 'remote' ? 'remote' : null),
    quote_status: estimate?.fee === null ? 'required' : 'not_required',
    ...financialRequestFields(money),
    pickup_required: false,
    pickup_parcel_count: 1,
    pickup_fee_settlement: null,
    pickup_contact_name: null,
    pickup_contact_phone: null,
    pickup_business_name: null,
    pickup_street_name: null,
    pickup_area_name: null,
    pickup_maps_link: null,
    pickup_latitude: null,
    pickup_longitude: null,
    pickup_window: null,
    pickup_instructions: null,
    customer_notes: [
      'Package: ' + (draft.item_name || 'Delivery link item'),
      draft.item_notes ? 'Item notes: ' + draft.item_notes : '',
      draft.delivery_notes ? 'Customer notes: ' + draft.delivery_notes : '',
      draft.internal_notes ? 'Internal link notes: ' + draft.internal_notes : ''
    ].filter(Boolean).join('\\n') || null
  };
  return { estimate, money, requestData };
}

window.openDeliveryLinkReview = async function(draftId) {
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return window.vdNotify('Review Not Available', 'Delivery link draft not found.', 'error');
  if (draft.status !== 'customer_completed') return window.vdNotify('Review Not Available', 'Only completed customer submissions can be reviewed.', 'warning');
  const overlay = ensureDeliveryLinkReviewModal();
  const body = el('#deliveryLinkReviewBody');
  const submitBtn = el('#submitDeliveryLinkOrderBtn');
  const saveBtn = el('#saveDeliveryLinkReviewBtn');
  const itemRows = draftItemsFor(draft.id).map(item => '<div style="padding:0.65rem 0.75rem; border:1px solid #edf3f2; border-radius:8px; background:#f8fbfa;"><strong>' + escapeHtml(item.item_name_snapshot) + '</strong><div style="font-size:0.8rem; color:#6a6a6a;">' + escapeHtml(moneyLabel(item.item_cost_snapshot) + ' x ' + item.quantity) + '</div></div>').join('');
  overlay.style.display = 'flex';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submit As Order';
    submitBtn.onclick = null;
  }
  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.onclick = () => saveDeliveryLinkReviewChanges(draft.id);
  }
  body.innerHTML = '<div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:0.75rem;">'
    + '<label class="form-group" style="margin:0;"><span>Item / Package</span><input class="input" id="reviewItemName" value="' + escapeHtml(draft.item_name || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Package Amount (TTD)</span><input class="input" id="reviewPackageAmount" type="number" min="0" step="0.01" value="' + escapeHtml(Number(draft.package_amount || 0).toFixed(2)) + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Customer Name</span><input class="input" id="reviewCustomerName" value="' + escapeHtml(draft.customer_name || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Customer Phone</span><input class="input" id="reviewCustomerPhone" value="' + escapeHtml(draft.customer_phone || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>House / Apt #</span><input class="input" id="reviewHouseNumber" value="' + escapeHtml(draft.house_number || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Street Name</span><input class="input" id="reviewStreetName" value="' + escapeHtml(draft.street_name || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Area / Community</span><input class="input" id="reviewAreaName" value="' + escapeHtml(draft.area_name || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Google Maps Link</span><input class="input" id="reviewMapsLink" value="' + escapeHtml(draft.maps_link || '') + '"></label>'
    + '<label class="form-group" style="margin:0;"><span>Payment Arrangement</span><select class="input" id="reviewPaymentOption"><option value="pkg-online" ' + (draft.payment_option === 'pkg-online' ? 'selected' : '') + '>Customer already paid package; customer pays delivery</option><option value="cod" ' + (draft.payment_option === 'cod' ? 'selected' : '') + '>Customer pays package and delivery</option><option value="cod-client-delivery" ' + (draft.payment_option === 'cod-client-delivery' ? 'selected' : '') + '>Customer pays package only; business pays delivery</option><option value="all-online" ' + (draft.payment_option === 'all-online' ? 'selected' : '') + '>Business pays delivery/all online</option></select></label>'
    + '<label class="form-group" style="margin:0;"><span>Business Fee Settlement</span><select class="input" id="reviewClientFeeSettlement"><option value="pay_separately" ' + (draft.client_fee_settlement !== 'deduct_from_remittance' ? 'selected' : '') + '>Pay separately</option><option value="deduct_from_remittance" ' + (draft.client_fee_settlement === 'deduct_from_remittance' ? 'selected' : '') + '>Deduct from remittance</option></select></label>'
    + '</div>'
    + (itemRows ? '<div style="display:grid; gap:0.5rem; margin-top:0.8rem;">' + itemRows + '</div>' : '')
    + '<div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:0.75rem; margin-top:0.75rem;"><label class="form-group" style="margin:0;"><span>Item Notes</span><textarea class="input" id="reviewItemNotes">' + escapeHtml(draft.item_notes || '') + '</textarea></label><label class="form-group" style="margin:0;"><span>Delivery Notes</span><textarea class="input" id="reviewDeliveryNotes">' + escapeHtml(draft.delivery_notes || '') + '</textarea></label></div>'
    + '<div style="display:flex; justify-content:flex-start; margin-top:0.85rem;"><button type="button" class="btn btn-primary" style="padding:0.65rem 0.9rem;" onclick="refreshDeliveryLinkReviewEstimate(deliveryLinkDrafts.find(item => item.id === \'' + draft.id + '\'))">Recalculate Estimate</button></div>'
    + '<div id="deliveryLinkReviewEstimate" style="margin-top:0.85rem;"></div>';
  ['reviewItemName', 'reviewPackageAmount', 'reviewCustomerName', 'reviewCustomerPhone', 'reviewHouseNumber', 'reviewStreetName', 'reviewAreaName', 'reviewMapsLink', 'reviewPaymentOption', 'reviewClientFeeSettlement', 'reviewItemNotes', 'reviewDeliveryNotes'].forEach(id => {
    el('#' + id)?.addEventListener('change', () => refreshDeliveryLinkReviewEstimate(draft));
  });
  refreshDeliveryLinkReviewEstimate(draft).catch(error => {
    const estimateBox = el('#deliveryLinkReviewEstimate');
    if (estimateBox) estimateBox.innerHTML = '<div style="padding:0.85rem; background:#fff3f3; border-radius:8px; color:#8b2020;">' + escapeHtml(error.message || 'Could not calculate this estimate.') + '</div>';
  });
};
async function submitDeliveryLinkAsOrder(draftId, requestData, reviewedDraft = null) {
  if (isSubmittingDeliveryLinkOrder) return;
  const draft = deliveryLinkDrafts.find(item => item.id === draftId);
  if (!draft) return;
  isSubmittingDeliveryLinkOrder = true;
  const button = el('#submitDeliveryLinkOrderBtn');
  if (button) {
    button.disabled = true;
    button.textContent = 'Submitting...';
  }
  try {
    if (reviewedDraft) await persistDeliveryLinkReviewDraft(reviewedDraft, { notify: false });
    const { data, error } = await supabase.rpc('submit_delivery_request_v2', { request_data: requestData });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    let submittedOrderId = result?.id || result?.order_id || null;
    if (!submittedOrderId && result?.order_number) {
      const { data: orderRow } = await supabase
        .from('orders')
        .select('id')
        .eq('business_client_id', business.id)
        .eq('order_number', result.order_number)
        .maybeSingle();
      submittedOrderId = orderRow?.id || null;
    }
    const { error: updateError } = await supabase
      .from('business_delivery_link_drafts')
      .update({ status: 'submitted_as_order', submitted_order_id: submittedOrderId, submitted_at: new Date().toISOString() })
      .eq('id', draftId)
      .eq('business_client_id', business.id)
      .eq('status', 'customer_completed');
    if (updateError) throw updateError;
    window.closeDeliveryLinkReview();
    await loadBusinessData();
    const submittedOrder = orders.find(order =>
      (submittedOrderId && order.id === submittedOrderId) ||
      (result?.order_number && order.order_number === result.order_number)
    );
    if (submittedOrder && window.confirm('Print delivery label for ' + submittedOrder.order_number + '?')) {
      printDeliveryLabel(submittedOrder.id);
    }
    window.switchPanel('delivery-link');
    window.vdNotify('Order Submitted', 'Delivery link was converted into order ' + (result?.order_number || '') + '.', 'success');
  } catch (error) {
    console.error('Delivery link submit-as-order error:', error);
    window.vdNotify('Order Not Submitted', error.message || 'Could not submit this delivery link as an order.', 'error');
  } finally {
    isSubmittingDeliveryLinkOrder = false;
    if (button) {
      button.disabled = false;
      button.textContent = 'Submit As Order';
    }
  }
}

async function submitBusinessOrder(event) {
  event?.preventDefault?.();
  event?.stopImmediatePropagation?.();
  if (isSubmittingBusinessOrder) return;
  isSubmittingBusinessOrder = true;
  if (!business) {
    window.vdNotify('Dashboard Loading', 'Your business dashboard is still loading or did not load your business account. Press Ctrl + F5, log in again, and try once more.', 'warning');
    isSubmittingBusinessOrder = false;
    return;
  }

  const ydChoice = ydDeliveryPrice();
  if (isYdHarvestIdentity(business) && ydChoice === null) {
    window.vdNotify('Check This Order', 'Enter the delivery price.', 'warning');
    el('#ydDeliveryPrice')?.focus();
    isSubmittingBusinessOrder = false;
    return;
  }

  const submitBtn = el('#submitOrderBtn');
  const originalText = submitBtn?.textContent || 'Submit Order';
  const paymentValue = el('#paymentType')?.value || '';
  const phoneDigits = el('#recipientPhone')?.value.replace(/\D/g, '') || '';
  const locationPayload = getLocationPayload();
  const packageDescription = el('#packageDesc')?.value.trim() || '';
  const specialNotes = el('#specialNotes')?.value.trim() || '';
  const clientFeeSettlement = el('#clientFeeSettlement')?.value || null;
  const pickupRequired = Boolean(el('#pickupRequired')?.checked);
  const pickupParcelCount = Number(el('#pickupParcelCount')?.value || 1);
  const pickupFeeSettlement = el('#pickupFeeSettlement')?.value || null;
  const pickupHasGps = Boolean(el('#pickupLatitude')?.value && el('#pickupLongitude')?.value);
  const labelPrintRequested = Boolean(el('#printLabelRequested')?.checked);
  const estimate = await estimateDeliveryZone(currentEstimateInput()).catch(error => {
    console.warn('Business submit estimate failed:', error);
    return latestBizEstimate;
  });

  const money = calculateOrderMoney({
    paymentOption: paymentValue,
    packageValue: paymentValue === 'cod' || paymentValue === 'cod-client-delivery' ? Number(el('#codAmount')?.value || 0) : 0,
    deliveryFee: estimate?.fee ?? null,
    clientFeeSettlement,
    pickupRequired,
    pickupParcelCount,
    pickupFeeSettlement,
    labelPrintRequested
  });
  const requestData = {
    business_client_id: business.id,
    customer_name: el('#recipientName')?.value.trim() || '',
    customer_phone: '868-' + phoneDigits,
    ...locationPayload,
    payment_type: paymentValue ? paymentMap[paymentValue] : '',
    cod_amount: money.packageValue,
    package_value: money.packageValue,
    estimated_fee: estimate?.fee ?? null,
    pricing_rate_band: estimate?.rateBand || (estimate?.status === 'remote' ? 'remote' : null),
    quote_status: estimate?.fee === null ? 'required' : 'not_required',
    ...financialRequestFields(money),
    pickup_contact_name: pickupRequired ? el('#pickupContactName')?.value.trim() : null,
    pickup_contact_phone: pickupRequired ? el('#pickupContactPhone')?.value.trim() : null,
    pickup_business_name: pickupRequired ? el('#pickupBusinessName')?.value.trim() : null,
    pickup_street_name: pickupRequired ? el('#pickupStreetName')?.value.trim() : null,
    pickup_area_name: pickupRequired ? el('#pickupAreaName')?.value.trim() : null,
    pickup_maps_link: pickupRequired ? el('#pickupMapsLink')?.value.trim() || null : null,
    pickup_latitude: pickupRequired && pickupHasGps ? Number(el('#pickupLatitude')?.value) : null,
    pickup_longitude: pickupRequired && pickupHasGps ? Number(el('#pickupLongitude')?.value) : null,
    pickup_window: pickupRequired ? el('#pickupWindow')?.value.trim() : null,
    pickup_instructions: pickupRequired ? el('#pickupInstructions')?.value.trim() : null,
    customer_notes: [`Package: ${packageDescription}`, specialNotes].filter(Boolean).join('\n') || null,
    ...(ydChoice !== null ? { client_delivery_fee: ydChoice } : {})
  };

  const validationError = validateOrderForm(requestData, {
    paymentValue,
    packageDescription,
    specialNotes,
    phoneDigits,
    clientFeeSettlement,
    pickupRequired,
    pickupParcelCount,
    pickupFeeSettlement,
    pickupContactName: el('#pickupContactName')?.value.trim() || '',
    pickupPhoneDigits: el('#pickupContactPhone')?.value.replace(/\D/g, '') || '',
    pickupStreetName: el('#pickupStreetName')?.value.trim() || '',
    pickupAreaName: el('#pickupAreaName')?.value.trim() || '',
    pickupMapsLink: el('#pickupMapsLink')?.value.trim() || '',
    pickupHasGps,
    pickupWindow: el('#pickupWindow')?.value.trim() || ''
  });
  if (validationError) {
    window.vdNotify('Check This Order', validationError, 'warning');
    isSubmittingBusinessOrder = false;
    return;
  }

  // If a pickup is already outstanding (requested, but not yet picked up or
  // cancelled) for this business, flag it before a second pickup fee gets
  // charged for what may really be the same physical pickup.
  if (pickupRequired) {
    const existingPickup = (orders || []).find(order =>
      order.pickup_required &&
      !order.pickup_picked_up_at &&
      !order.pickup_cancelled_at &&
      !['cancelled', 'rejected'].includes(order.order_status)
    );
    if (existingPickup) {
      const proceed = window.confirm(
        `A pickup was already requested with order ${existingPickup.order_number} (${existingPickup.customer_name}), and it hasn't been picked up yet. ` +
        `This could mean you get charged twice for the same pickup. Do you still want to place this second pickup request?`
      );
      if (!proceed) {
        isSubmittingBusinessOrder = false;
        return;
      }
    }
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting...';
  }

  try {
    const { data, error } = await supabase.rpc('submit_delivery_request_v2', { request_data: requestData });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    el('#successModal h3').textContent = 'Order Submitted!';
    el('#successModal p').innerHTML = `Order <strong>${escapeHtml(result?.order_number || 'Submitted')}</strong> has been received and is waiting for zone confirmation.`;
    el('#successModal').classList.add('active');
    el('#orderForm').reset();
    window.resetOrderForm();
    try {
      await loadBusinessData();
      const submittedOrder = orders.find(order => order.order_number === result?.order_number);
      if (submittedOrder && window.confirm(`Print delivery label for ${submittedOrder.order_number}?`)) {
        printDeliveryLabel(submittedOrder.id);
      }
    } catch (refreshError) {
      console.error('Business dashboard refresh error after submission:', refreshError);
      showDashboardLoadError('The order was submitted, but the dashboard could not refresh. Do not submit the same order again. Reload after the database update is complete.');
    }
  } catch (error) {
    console.error('Business order submit error:', error);
    window.vdNotify('Order Not Submitted', `Sorry, this order could not be submitted. ${error?.message || 'Please try again or contact VirtuDrop.'}`, 'error');
  } finally {
    isSubmittingBusinessOrder = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = originalText;
    }
  }
}

window.switchPanel = function(id, opts) {
  const target = document.getElementById('panel-' + id);
  if (!target) return;
  all('.panel').forEach(panel => panel.classList.remove('active'));
  all('[data-panel]').forEach(item => item.classList.remove('active'));
  target.classList.add('active');
  // Leaving the orders list drops the attention-box filter.
  if (id !== 'active' && ordersAttention) {
    ordersAttention = '';
    renderActive();
  }
  all(`[data-panel="${id}"]`).forEach(item => item.classList.add('active'));
  setText('#pageTitle', panelTitles[id] || id);
  try { window.vdOnPanelChange?.(id); } catch (error) { console.warn('Panel change hook failed:', error); }
  closeSidebar();
  window.scrollTo(0, 0);
  if (currentUser && business && ['active', 'history', 'delivery-link'].includes(id)) {
    loadBusinessData().catch(error => console.warn('Business dashboard refresh failed:', error));
  }
  window.vdUpdateScrollJumpVisibility?.();
  // Skip re-recording when this switch was itself driven by the in-app
  // back/forward buttons or a native popstate event (see bindUi) -- those
  // already moved panelNavPos to the right spot and must not push a new
  // history entry on top of it.
  if (!opts || !opts.skipHistory) recordPanelNav(id);
  updateNavHistoryButtons();
};

// Records a real (non back/forward) panel switch: truncates any forward
// history past the current position (same rule a normal browser follows
// when you navigate after going back), pushes the new panel, and gives the
// browser its own history entry to step through -- so a later back press or
// swipe-back lands on the previous in-app panel instead of exiting to the
// auth page.
function recordPanelNav(id) {
  if (panelNavStack[panelNavPos] === id) return;
  panelNavStack = panelNavStack.slice(0, panelNavPos + 1);
  panelNavStack.push(id);
  panelNavPos = panelNavStack.length - 1;
  try {
    history.pushState({ vdNavPos: panelNavPos }, '', location.href);
  } catch (error) { /* history API unavailable (e.g. sandboxed preview) -- buttons still work */ }
}

function updateNavHistoryButtons() {
  const backBtn = el('#navBackBtn');
  const forwardBtn = el('#navForwardBtn');
  if (backBtn) backBtn.disabled = panelNavPos <= 0;
  if (forwardBtn) forwardBtn.disabled = panelNavPos >= panelNavStack.length - 1;
}

// Both buttons delegate to the real history API rather than switching the
// panel directly, so an in-app click and a native back/forward press are
// handled by the exact same popstate path and can never drift out of sync.
window.vdNavBack = function() {
  if (panelNavPos <= 0) return;
  history.back();
};
window.vdNavForward = function() {
  if (panelNavPos >= panelNavStack.length - 1) return;
  history.forward();
};

window.closeModal = function() {
  el('#successModal')?.classList.remove('active');
  window.switchPanel('active');
};

window.resetOrderForm = function() {
  const gpsResult = el('#gpsResult');
  if (gpsResult) {
    gpsResult.style.display = 'none';
    gpsResult.textContent = '';
    delete gpsResult.dataset.lat;
    delete gpsResult.dataset.lng;
  }
  latestBizEstimate = null;
  el('#bizEstimateBlock')?.style.setProperty('display', 'none');
  clearOrderValidation();
  el('#codAmountBlock')?.style.setProperty('display', 'none');
  el('#pickupDetails')?.style.setProperty('display', 'none');
  const pickupGpsResult = el('#pickupGpsResult');
  if (pickupGpsResult) {
    pickupGpsResult.style.display = 'none';
    pickupGpsResult.textContent = '';
  }
  if (el('#pickupLatitude')) el('#pickupLatitude').value = '';
  if (el('#pickupLongitude')) el('#pickupLongitude').value = '';
  orderCatalogSelection.clear();
  if (el('#orderCatalogSearch')) el('#orderCatalogSearch').value = '';
  renderOrderCatalogSelector();
  const street = el('#streetName');
  const area = el('#areaName');
  if (street) street.required = false;
  if (area) area.required = false;

  // Belt-and-braces beyond the native form.reset() the caller already ran:
  // explicitly blank every field by id, so a browser that offers to
  // autofill these from what was typed on the last order (very common on
  // name/phone/address-shaped fields) can't leave old customer details
  // sitting in the form after it's been "cleared".
  ['recipientName', 'recipientPhone', 'packageDesc', 'codAmount', 'specialNotes',
   'mapsLink', 'houseNum', 'streetName', 'areaName',
   'pickupContactName', 'pickupContactPhone', 'pickupBusinessName',
   'pickupStreetName', 'pickupAreaName', 'pickupMapsLink', 'pickupWindow', 'pickupInstructions'
  ].forEach(id => { const field = el('#' + id); if (field) field.value = ''; });
  if (el('#pickupRequired')) el('#pickupRequired').checked = false;
  if (el('#printLabelRequested')) el('#printLabelRequested').checked = false;
  if (el('#paymentType')) el('#paymentType').value = '';
  if (el('#pickupParcelCount')) el('#pickupParcelCount').value = '1';

  // Reset the address tabs back to their default (Maps Link) and close the
  // repeat-customer dropdown, so nothing from the submitted order is left
  // showing on screen either.
  const shareBtn = all('.loc-tab').find(button => button.getAttribute('onclick')?.includes("'share'"));
  if (typeof window.switchLocTab === 'function') window.switchLocTab('share', shareBtn);
  el('#recipientNameSuggestions')?.classList.remove('open');
  window.__previousCustomerMatches = [];
};

window.switchLocTab = function(tab, btn) {
  activeLocTab = tab;
  manualLocationMode = tab === 'manual';
  all('.loc-panel').forEach(panel => panel.style.display = 'none');
  all('.loc-tab').forEach(button => {
    button.style.background = 'transparent';
    button.style.color = '#4a4a4a';
  });
  const panel = el('#loc-' + tab);
  if (panel) panel.style.display = 'block';
  if (btn) {
    btn.style.background = '#122C2A';
    btn.style.color = '#ffffff';
  }
  const street = el('#streetName');
  const area = el('#areaName');
  if (street) street.required = tab === 'manual';
  if (area) area.required = tab === 'manual';
  if (tab === 'manual') {
    clearSharedLocationForManualEdit();
    updateBizEstimate();
  }
};


function capturePickupLocation({ resultSelector, latSelector, lngSelector }) {
  const result = el(resultSelector);
  if (!result) return;
  if (!navigator.geolocation) {
    result.style.display = 'block';
    result.style.background = '#fff3f3';
    result.textContent = 'Geolocation is not supported by this browser.';
    return;
  }
  result.style.display = 'block';
  result.style.background = '#E8F3EC';
  result.textContent = 'Detecting pickup location...';
  navigator.geolocation.getCurrentPosition(
    position => {
      const lat = position.coords.latitude.toFixed(6);
      const lng = position.coords.longitude.toFixed(6);
      if (el(latSelector)) el(latSelector).value = lat;
      if (el(lngSelector)) el(lngSelector).value = lng;
      result.textContent = `Pickup location captured: ${lat}, ${lng}.`;
    },
    error => {
      result.style.background = '#fff3f3';
      const needsSecureOrigin = location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname);
      result.textContent = needsSecureOrigin
        ? 'Current location needs HTTPS in most browsers. Use the live secure site or paste a pickup Google Maps link.'
        : `Could not access pickup location${error?.message ? `: ${error.message}` : ''}. Allow location permission, then try again.`;
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
  );
}

window.usePickupCurrentLocation = function() {
  capturePickupLocation({
    resultSelector: '#pickupGpsResult',
    latSelector: '#pickupLatitude',
    lngSelector: '#pickupLongitude'
  });
};

window.useEditPickupCurrentLocation = function() {
  capturePickupLocation({
    resultSelector: '#editPickupGpsResult',
    latSelector: '#editPickupLatitude',
    lngSelector: '#editPickupLongitude'
  });
};

window.copyLink = function() {
  window.switchPanel?.('delivery-link');
  window.vdNotify('Create Unique Link', 'Use Create Delivery Link to generate a customer-specific delivery link.', 'info');
};

window.shareLink = function() {
  window.copyLink();
};

const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.8 21.8 0 0 1 5.06-5.94M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 7 11 7a21.78 21.78 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';

window.togglePasswordVisibility = function(inputId, btn) {
  const input = el('#' + inputId);
  if (!input) return;
  const nowShowing = input.type === 'password';
  input.type = nowShowing ? 'text' : 'password';
  btn.setAttribute('aria-label', nowShowing ? 'Hide password' : 'Show password');
  btn.innerHTML = nowShowing ? EYE_OFF_SVG : EYE_OPEN_SVG;
};

function closeSidebar() {
  el('#sidebar')?.classList.remove('open');
  el('#sidebarOverlay')?.classList.remove('active');
}

function bindUi() {
  // Plant our own history entry under the panel that's already showing
  // (overview, on a fresh load) and listen for the browser to step back/
  // forward through the ones recordPanelNav adds from here on. This is what
  // stops a single back-press or edge-swipe from skipping straight past the
  // dashboard to the VirtuForms auth page.
  try {
    history.replaceState({ vdNavPos: 0 }, '', location.href);
    // A single guard entry on top of the real one above: landing back on
    // this pad is what a back-press from the very first panel the user
    // sees (before they've navigated anywhere) hits first, instead of
    // leaving straight for the entry the browser had before the dashboard
    // ever loaded (the auth page).
    history.pushState({ vdNavPos: 0 }, '', location.href);
  } catch (error) { /* history API unavailable (e.g. sandboxed preview) */ }
  window.addEventListener('popstate', event => {
    const state = event.state;
    if (state && typeof state.vdNavPos === 'number' && panelNavStack[state.vdNavPos]) {
      panelNavPos = state.vdNavPos;
      window.switchPanel(panelNavStack[panelNavPos], { skipHistory: true });
    } else {
      // Landed on an entry from before the dashboard ever loaded (shouldn't
      // normally be reachable -- see the re-pad below) -- replant on the
      // root panel rather than letting the view go stale.
      panelNavPos = 0;
      window.switchPanel(panelNavStack[0] || 'overview', { skipHistory: true });
    }
    if (panelNavPos === 0) {
      // Re-pad every time the user lands back on the root panel, so the
      // *next* back/swipe lands on this fresh pad again rather than ever
      // reaching the real entry before the dashboard -- this is what keeps
      // back/swipe from the root from ever exiting to the auth page.
      try { history.pushState({ vdNavPos: 0 }, '', location.href); } catch (error) { /* ignore */ }
    }
  });
  updateNavHistoryButtons();

  all('[data-panel]').forEach(button => {
    button.addEventListener('click', () => window.switchPanel(button.dataset.panel));
  });
  el('#catalogItemForm')?.addEventListener('submit', saveCatalogItem);
  el('#catalogEditForm')?.addEventListener('submit', saveCatalogEditItem);
  el('#catalogEditModal')?.addEventListener('click', event => {
    if (event.target.id === 'catalogEditModal') window.closeCatalogEditModal();
  });
  el('#catalogAddModal')?.addEventListener('click', event => {
    if (event.target.id === 'catalogAddModal') window.closeCatalogAddModal();
  });
  el('#catalogUploadInput')?.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    try {
      await importCatalogCsv(file);
    } finally {
      event.target.value = '';
    }
  });
  el('#bulkOrderUploadInput')?.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (file) await handleBulkOrderFile(file);
  });
  const bulkZone = el('#bulkUploadZone');
  if (bulkZone) {
    bulkZone.addEventListener('dragover', event => {
      event.preventDefault();
      bulkZone.classList.add('drag-over');
    });
    bulkZone.addEventListener('dragleave', () => bulkZone.classList.remove('drag-over'));
    bulkZone.addEventListener('drop', async event => {
      event.preventDefault();
      bulkZone.classList.remove('drag-over');
      const file = event.dataTransfer?.files?.[0];
      if (file) await handleBulkOrderFile(file);
    });
  }
  el('#bulkRowEditModal')?.addEventListener('click', event => {
    if (event.target.id === 'bulkRowEditModal') window.closeBulkRowEditModal();
  });
  el('#settlementDetailModal')?.addEventListener('click', event => {
    if (event.target.id === 'settlementDetailModal') window.closeSettlementDetails();
  });
  el('#bulkRowEditForm')?.addEventListener('submit', saveBulkRowEdit);
  el('#settingsForm')?.addEventListener('submit', saveSettingsForm);
  el('#settingsPasswordForm')?.addEventListener('submit', saveSettingsPassword);
  el('#deliveryLinkDraftForm')?.addEventListener('submit', createDeliveryLinkDraft);

  // Esc closes whichever popup/modal is currently open.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const vdOverlay = document.getElementById('vdNotifyOverlay');
    if (vdOverlay?.classList.contains('show')) { window.vdNotifyClose?.(); return; }
    const activeModals = [
      ['#orderDetailModal', 'closeOrderDetails'],
      ['#settlementDetailModal', 'closeSettlementDetails'],
      ['#catalogAddModal', 'closeCatalogAddModal'],
      ['#catalogEditModal', 'closeCatalogEditModal'],
      ['#bulkRowEditModal', 'closeBulkRowEditModal'],
      ['#successModal', 'closeModal']
    ];
    for (const [selector, closerName] of activeModals) {
      const node = el(selector);
      if (node?.classList.contains('active')) { window[closerName]?.(); return; }
    }
    const linkOverlay = el('#deliveryLinkReviewOverlay');
    if (linkOverlay && linkOverlay.style.display && linkOverlay.style.display !== 'none') {
      window.closeDeliveryLinkReview?.();
      return;
    }
    closeOrderKebabMenus?.();
  });

  el('#overviewPeriod')?.addEventListener('change', event => {
    overviewPeriod = event.target.value;
    renderOverview();
  });

  all('.orders-tab').forEach(button => {
    button.addEventListener('click', () => {
      ordersTab = button.dataset.orderTab;
      ordersAttention = '';
      all('.orders-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton === button));
      renderActive();
    });
  });
  el('#ordersSearch')?.addEventListener('input', event => {
    ordersSearchText = event.target.value;
    renderActive();
  });
  el('#ordersFilterStatus')?.addEventListener('change', event => {
    ordersFilterStatus = event.target.value;
    renderActive();
  });
  el('#ordersFilterZone')?.addEventListener('change', event => {
    ordersFilterZone = event.target.value;
    renderActive();
  });
  el('#ordersFilterDate')?.addEventListener('change', event => {
    ordersFilterDate = event.target.value;
    renderActive();
  });
  el('#ordersFilterPayment')?.addEventListener('change', event => {
    ordersFilterPayment = event.target.value;
    renderActive();
  });
  el('#ordersFilterClear')?.addEventListener('click', () => {
    ordersAttention = '';
    ordersSearchText = '';
    ordersFilterStatus = '';
    ordersFilterZone = '';
    ordersFilterDate = '';
    ordersFilterPayment = '';
    if (el('#ordersSearch')) el('#ordersSearch').value = '';
    if (el('#ordersFilterStatus')) el('#ordersFilterStatus').value = '';
    if (el('#ordersFilterZone')) el('#ordersFilterZone').value = '';
    if (el('#ordersFilterDate')) el('#ordersFilterDate').value = '';
    if (el('#ordersFilterPayment')) el('#ordersFilterPayment').value = '';
    renderActive();
  });

  el('#historySearch')?.addEventListener('input', event => {
    historySearchText = event.target.value;
    renderHistory();
  });
  el('#historyStatusSelect')?.addEventListener('change', event => {
    historyTab = event.target.value;
    renderHistory();
  });
  el('#historyDateRange')?.addEventListener('change', event => {
    const iso = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const today = new Date();
    const range = event.target.value;
    historyFilterDateTo = '';
    if (range === 'today') historyFilterDateFrom = iso(today);
    else if (range === '7d') historyFilterDateFrom = iso(new Date(today.getTime() - 6 * 86400000));
    else if (range === '30d') historyFilterDateFrom = iso(new Date(today.getTime() - 29 * 86400000));
    else if (range === 'month') historyFilterDateFrom = iso(new Date(today.getFullYear(), today.getMonth(), 1));
    else historyFilterDateFrom = '';
    renderHistory();
  });
  el('#historyFilterClear')?.addEventListener('click', () => {
    historyTab = 'all';
    historySearchText = '';
    historyFilterDateFrom = '';
    historyFilterDateTo = '';
    if (el('#historySearch')) el('#historySearch').value = '';
    if (el('#historyDateRange')) el('#historyDateRange').value = '';
    if (el('#historyStatusSelect')) el('#historyStatusSelect').value = 'all';
    renderHistory();
  });
  all('.cod-tab').forEach(button => {
    button.addEventListener('click', () => {
      codTab = button.dataset.codTab;
      all('.cod-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton === button));
      // Inline display:none on the non-overview panels (see dashboard.html)
      // outranks a class-based CSS rule, so the shown/hidden state is set
      // directly here rather than relying on .cod-tab-panel.active alone.
      all('.cod-tab-panel').forEach(panel => {
        const isActive = panel.dataset.codPanel === codTab;
        panel.classList.toggle('active', isActive);
        panel.style.display = isActive ? 'block' : 'none';
      });
      renderCod();
    });
  });
  el('#codSearch')?.addEventListener('input', event => {
    codSearchText = event.target.value;
    renderCod();
  });
  el('#codFilterStatus')?.addEventListener('change', event => {
    codFilterStatus = event.target.value;
    renderCod();
  });
  el('#codFilterDate')?.addEventListener('change', event => {
    codFilterDate = event.target.value;
    renderCod();
  });
  el('#codFilterClear')?.addEventListener('click', () => {
    codSearchText = '';
    codFilterStatus = '';
    codFilterDate = '';
    if (el('#codSearch')) el('#codSearch').value = '';
    if (el('#codFilterStatus')) el('#codFilterStatus').value = '';
    if (el('#codFilterDate')) el('#codFilterDate').value = '';
    renderCod();
  });
  el('#codStatementPeriod')?.addEventListener('change', event => {
    codStatementPeriod = event.target.value;
    renderCodStatement();
  });

  all('.exception-tab').forEach(button => {
    button.addEventListener('click', () => {
      exceptionTab = button.dataset.exceptionTab;
      all('.exception-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton === button));
      renderFailed();
    });
  });
  el('#exceptionReason')?.addEventListener('change', event => {
    exceptionTab = event.target.value;
    all('.exception-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton.dataset.exceptionTab === exceptionTab));
    renderFailed();
  });
  window.addEventListener('resize', () => { if (el('#panel-active.active')) { if (ordersTab === 'exceptions') renderFailed(); else renderActive(); } if (el('#panel-catalog.active')) renderCatalog(); if (el('#panel-history.active')) renderHistory(); });
  el('#exceptionSearch')?.addEventListener('input', event => {
    exceptionSearchText = event.target.value;
    renderFailed();
  });
  el('#exceptionFilterDate')?.addEventListener('change', event => {
    exceptionFilterDate = event.target.value;
    renderFailed();
  });
  el('#exceptionFilterClear')?.addEventListener('click', () => {
    exceptionSearchText = '';
    exceptionFilterDate = '';
    exceptionTab = 'all';
    if (el('#exceptionSearch')) el('#exceptionSearch').value = '';
    if (el('#exceptionFilterDate')) el('#exceptionFilterDate').value = '';
    if (el('#exceptionReason')) el('#exceptionReason').value = 'all';
    all('.exception-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton.dataset.exceptionTab === 'all'));
    renderFailed();
  });

  all('.notif-tab').forEach(button => {
    button.addEventListener('click', () => {
      notifTab = button.dataset.notifTab || 'all';
      all('.notif-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton === button));
      renderNotifications();
    });
  });
  el('#notifSearch')?.addEventListener('input', event => {
    notifSearchText = event.target.value;
    renderNotifications();
  });

  all('.bulk-tab').forEach(button => {
    button.addEventListener('click', () => {
      bulkTab = button.dataset.bulkTab || 'all';
      all('.bulk-tab').forEach(tabButton => tabButton.classList.toggle('active', tabButton === button));
      window.renderBulkOrders();
    });
  });
  el('#bulkSearch')?.addEventListener('input', event => {
    bulkSearchText = event.target.value || '';
    window.renderBulkOrders();
  });

  el('#mobileMenuBtn')?.addEventListener('click', () => {
    el('#sidebar')?.classList.add('open');
    el('#sidebarOverlay')?.classList.add('active');
  });
  el('#sidebarOverlay')?.addEventListener('click', closeSidebar);
  el('#sidebarCloseBtn')?.addEventListener('click', closeSidebar);

  // Order History: Export XLSX collapsed behind a small icon button.
  const historyExportToggle = el('#historyExportToggle');
  const historyExportPanel = el('#historyExportPanel');
  if (historyExportToggle && historyExportPanel) {
    historyExportToggle.addEventListener('click', () => {
      const isOpen = historyExportPanel.style.display !== 'none';
      historyExportPanel.style.display = isOpen ? 'none' : 'block';
      historyExportToggle.classList.toggle('active', !isOpen);
      historyExportToggle.setAttribute('aria-expanded', String(!isOpen));
    });
  }

  setText('#topbarDate', new Date().toLocaleDateString('en-TT', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }));

  el('#recipientPhone')?.addEventListener('input', event => {
    let value = event.target.value.replace(/\D/g, '');
    if (value.length > 3) value = value.slice(0, 3) + '-' + value.slice(3, 7);
    event.target.value = value;
  });

  function syncAmountField() {
    const paymentValue = el('#paymentType')?.value || '';
    const block = el('#codAmountBlock');
    const amount = el('#codAmount');
    const settlementBlock = el('#clientFeeSettlementBlock');
    const settlement = el('#clientFeeSettlement');
    if (!block || !amount) return;

    block.style.display = paymentValue === 'cod' || paymentValue === 'cod-client-delivery' ? 'flex' : 'none';
    amount.disabled = paymentValue !== 'cod' && paymentValue !== 'cod-client-delivery';
    amount.required = paymentValue === 'cod' || paymentValue === 'cod-client-delivery';
    if (paymentValue !== 'cod' && paymentValue !== 'cod-client-delivery') amount.value = '';
    if (settlementBlock) settlementBlock.style.display = paymentValue === 'all-online' || paymentValue === 'cod-client-delivery' ? 'flex' : 'none';
    if (settlement) {
      settlement.required = paymentValue === 'all-online' || paymentValue === 'cod-client-delivery';
      if (paymentValue !== 'all-online' && paymentValue !== 'cod-client-delivery') settlement.value = '';
    }
    updateBizEstimate();
  }

  el('#paymentType')?.addEventListener('change', syncAmountField);
  el('#clientFeeSettlement')?.addEventListener('change', updateBizEstimate);
  el('#pickupRequired')?.addEventListener('change', event => {
    const enabled = event.target.checked;
    if (el('#pickupDetails')) el('#pickupDetails').style.display = enabled ? '' : 'none';
    updateBizEstimate();
  });
  el('#pickupParcelCount')?.addEventListener('input', () => {
    const count = Number(el('#pickupParcelCount')?.value || 1);
    if (el('#pickupFeeSettlementBlock')) el('#pickupFeeSettlementBlock').style.display = count >= 5 ? 'none' : '';
    updateBizEstimate();
  });
  el('#pickupFeeSettlement')?.addEventListener('change', updateBizEstimate);
  el('#printLabelRequested')?.addEventListener('change', updateBizEstimate);
  syncAmountField();

  const darkToggle = el('#darkModeToggle');
  if (localStorage.getItem('vd-dark') === 'true') {
    document.body.classList.add('dark-mode');
    if (darkToggle) darkToggle.checked = true;
  }
  darkToggle?.addEventListener('change', () => {
    document.body.classList.toggle('dark-mode', darkToggle.checked);
    localStorage.setItem('vd-dark', darkToggle.checked);
  });

  window.submitBusinessOrder = submitBusinessOrder;
  el('#orderForm')?.addEventListener('submit', submitBusinessOrder);
  el('#submitOrderBtn')?.addEventListener('click', submitBusinessOrder);
  window.resetOrderForm();


  // Wire location inputs to estimate updater - use delegation so hidden panel inputs are covered
  document.addEventListener("input", event => {
    const id = event.target?.id;
    if (id === "mapsLink" || id === "areaName" || id === "streetName" || id === "houseNum" || id === "codAmount") {
      if (id === "mapsLink") {
        manualLocationMode = false;
        activeLocTab = 'share';
        const gpsResult = el("#gpsResult");
        if (gpsResult) {
          delete gpsResult.dataset.lat;
          delete gpsResult.dataset.lng;
          delete gpsResult.dataset.resolvedMapsLink;
          gpsResult.textContent = "";
          gpsResult.style.display = "none";
        }
        const house = el("#houseNum");
        const street = el("#streetName");
        const area = el("#areaName");
        if (house) house.value = "";
        if (street) street.value = "";
        if (area) area.value = "";
      }
      if (id === "houseNum" || id === "streetName" || id === "areaName") {
        clearSharedLocationForManualEdit();
        const message = validateManualAddress(el("#streetName")?.value, el("#areaName")?.value);
        const error = el("#streetNameErr");
        if (error) {
          error.textContent = message;
          error.style.display = message && el("#streetName")?.value && el("#areaName")?.value ? "block" : "none";
        }
        el("#streetName")?.classList.toggle("has-error", Boolean(message && el("#streetName")?.value && el("#areaName")?.value));
      }
      updateBizEstimate();
    }
  });

  document.addEventListener("change", event => {
    const id = event.target?.id;
    if (id === "paymentType") {
      window.vdSyncBusinessAmountField && window.vdSyncBusinessAmountField();
    }
  });

  const logout = el('#businessLogoutBtn');
  if (logout) {
    logout.onclick = async () => {
      localStorage.setItem('vd-explicit-logout', String(Date.now()));
      await supabase.auth.signOut();
      window.location.href = 'auth.html';
    };
  }
}

// ── Notification badge ────────────────────────────────────────────
// Reads straight off the already-loaded `notifications` state (no separate
// query) -- it's refreshed whenever loadBusinessData() runs, and kept in
// sync in between by openNotification() flipping `read` locally as items
// are viewed.
// Live counts shown on the Orders / COD Records / Delivery Exceptions nav
// items (sidebar menu and, where one exists, the bottom nav) -- each reuses
// the exact same counting logic as that page's own "needs attention" number,
// so the nav badge never disagrees with what the page itself shows.
function setNavBadge(panelId, count) {
  all(`[data-panel="${panelId}"] .nav-badge`).forEach(badge => {
    badge.textContent = count > 9 ? '9+' : (count > 0 ? count : '');
    badge.style.display = count > 0 ? '' : 'none';
  });
}

function updateNavBadges() {
  const activeCount = orders.filter(order => activeStatuses.includes(order.order_status)).length;
  const codAttentionCount = codOrders().filter(order => ['awaiting', 'disputed'].includes(codOrderStatusKey(order))).length;
  setNavBadge('active', activeCount);
  setNavBadge('cod-records', codAttentionCount);
}

function updateNotificationBadge() {
  const count = notifications.filter(n => !n.read).length;
  const badge = el('[data-panel="notifications"] .nav-badge');
  if (badge) {
    badge.textContent = count > 0 ? count : '';
    badge.style.display = count > 0 ? '' : 'none';
  }
  const topbarCount = el('#topbarNotifCount');
  if (topbarCount) {
    topbarCount.textContent = count > 9 ? '9+' : (count > 0 ? count : '');
    topbarCount.classList.toggle('show', count > 0);
  }
}

bindUi();
loadBusinessData().catch(error => {
  console.error('Business dashboard load error:', error);
  showDashboardLoadError(error?.message || undefined);
  const catalogList = el('#catalogItemsList');
  if (catalogList) catalogList.innerHTML = '<p style="color:#e05555;">Catalog could not load. Check that the catalog database migration has been applied.</p>';
  const linkBody = el('#deliveryLinkDraftsBody');
  if (linkBody) linkBody.innerHTML = '<tr><td colspan="3" style="padding:1rem; color:#e05555;">Delivery links could not load. Check that the delivery-link database migration has been applied.</td></tr>';
  const linkCards = el('#deliveryLinkDraftsCards');
  if (linkCards) linkCards.innerHTML = '<p style="color:#e05555;">Delivery links could not load. Check that the delivery-link database migration has been applied.</p>';
});
