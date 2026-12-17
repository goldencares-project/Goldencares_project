const {
  onCall,
  HttpsError,
  MAPS_GEOCODING_SERVER_API_KEY,
  MAPS_PLACES_GEOCODE_API_KEY,
  requireSecret,
  withRetry,
} = require("./common");

function buildLocationFallback() {
  return {
    address: "Location selected",
    formatted: "",
    components: {},
    street: "",
    subLocality: "",
    locality: "",
    administrativeArea: "",
    subAdministrativeArea: "",
    postalCode: "",
    country: "",
  };
}

function mapAddressComponents(components = []) {
  const mapped = {};
  for (const comp of components) {
    const value = comp.long_name || comp.longText || comp.short_name || comp.shortText || "";
    if (!value) {
      continue;
    }
    for (const type of comp.types || []) {
      if (!mapped[type]) {
        mapped[type] = value;
      }
    }
  }
  return mapped;
}

function buildGeocodePayload(result, components) {
  const primaryLine = components.street_number && components.route
    ? `${components.street_number} ${components.route}`
    : components.route || components.premise || components.subpremise || null;
  const addressParts = [
    primaryLine,
    components.premise && components.premise !== primaryLine
      ? components.premise
      : null,
    components.subpremise && components.subpremise !== primaryLine
      ? components.subpremise
      : null,
    components.neighborhood || null,
    components.sublocality_level_2 || null,
    components.sublocality_level_1 || components.sublocality || null,
    components.locality || null,
    components.administrative_area_level_2 || null,
  ]
    .filter(Boolean)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.endsWith(":"));

  const seen = new Set();
  const uniqueParts = addressParts.filter((part) => {
    const key = part.toLowerCase().trim();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  return {
    address: uniqueParts.length > 0
      ? uniqueParts.join(", ")
      : (result.formatted_address || "Location selected"),
    formatted: result.formatted_address || "",
    components,
    street: primaryLine || "",
    subLocality: components.sublocality_level_1 ||
      components.sublocality ||
      components.neighborhood ||
      "",
    locality: components.locality || "",
    administrativeArea: components.administrative_area_level_1 || "",
    subAdministrativeArea: components.administrative_area_level_2 || "",
    postalCode: components.postal_code || "",
    country: components.country || "",
  };
}

exports.geocodeAddress = onCall(
  {
    enforceAppCheck: false,
    cors: true,
    secrets: [MAPS_GEOCODING_SERVER_API_KEY],
  },
  async (request) => {
    const latitude = request.data?.latitude ?? request.data?.lat;
    const longitude = request.data?.longitude ?? request.data?.lng;
    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Valid latitude (-90..90) and longitude (-180..180) are required."
      );
    }

    const apiKey = requireSecret(
      MAPS_GEOCODING_SERVER_API_KEY,
      "Geocoding service is not configured."
    );

    const url =
      `https://maps.googleapis.com/maps/api/geocode/json` +
      `?latlng=${latitude},${longitude}` +
      `&key=${apiKey}` +
      `&language=en` +
      `&result_type=street_address|premise|subpremise|` +
      `sublocality_level_1|sublocality|locality`;

    try {
      const response = await withRetry(() => fetch(url), { label: 'geocodeAddress', maxAttempts: 3, baseMs: 300 });
      const data = await response.json();

      if (data.status !== "OK" || !data.results || data.results.length === 0) {
        console.error(
          "[geocode] API error:",
          data.status,
          data.error_message || ""
        );
        return buildLocationFallback();
      }

      const preferredTypes = [
        "street_address",
        "premise",
        "subpremise",
        "route",
        "sublocality_level_2",
        "sublocality_level_1",
        "sublocality",
        "locality",
      ];

      let bestResult = data.results[0];
      for (const type of preferredTypes) {
        const match = data.results.find((item) => item.types?.includes(type));
        if (match) {
          bestResult = match;
          break;
        }
      }

      const components = mapAddressComponents(bestResult.address_components || []);
      const payload = buildGeocodePayload(bestResult, components);
      console.log("[geocode] Result:", payload.address);
      return payload;
    } catch (err) {
      console.error("Geocoding API error:", err);
      throw new HttpsError("internal", "Geocoding request failed.");
    }
  }
);

exports.placeSearch = onCall(
  {
    enforceAppCheck: false,
    cors: true,
    secrets: [MAPS_PLACES_GEOCODE_API_KEY],
  },
  async (request) => {
    const input = String(request.data?.input || "").trim();
    if (input.length < 2) {
      throw new HttpsError("invalid-argument", "input must be at least 2 characters");
    }

    const apiKey = requireSecret(
      MAPS_PLACES_GEOCODE_API_KEY,
      "Places search service is not configured."
    );

    const sessionToken = String(request.data?.sessionToken || "").trim();
    const rawLatitude = request.data?.latitude;
    const rawLongitude = request.data?.longitude;
    const latitude = Number(rawLatitude);
    const longitude = Number(rawLongitude);
    const latitudeProvided = rawLatitude !== undefined && rawLatitude !== null;
    const longitudeProvided = rawLongitude !== undefined && rawLongitude !== null;
    if ((latitudeProvided && !Number.isFinite(latitude)) || (longitudeProvided && !Number.isFinite(longitude))) {
      throw new HttpsError("invalid-argument", "latitude/longitude must be valid numbers");
    }
    const hasBiasPoint =
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180;

    const payload = {
      input,
      languageCode: "en",
      regionCode: "IN",
      includeQueryPredictions: false,
      ...(sessionToken ? { sessionToken } : {}),
      locationBias: {
        circle: {
          center: {
            latitude: hasBiasPoint ? latitude : 30.7333,
            longitude: hasBiasPoint ? longitude : 76.7794,
          },
          radius: 45000,
        },
      },
    };

    try {
      const response = await withRetry(
        () => fetch(
          "https://places.googleapis.com/v1/places:autocomplete",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": apiKey,
              "X-Goog-FieldMask": [
                "suggestions.placePrediction.placeId",
                "suggestions.placePrediction.text.text",
                "suggestions.placePrediction.structuredFormat.mainText.text",
                "suggestions.placePrediction.structuredFormat.secondaryText.text",
              ].join(","),
            },
            body: JSON.stringify(payload),
          }
        ),
        { label: 'placeSearch', maxAttempts: 3, baseMs: 300 }
      );
      const data = await response.json();

      if (!response.ok) {
        const upstreamMessage = data?.error?.message || "Unknown Places API error";
        console.error("Maps API Error:", data || upstreamMessage);
        if (response.status >= 400 && response.status < 500) {
          throw new HttpsError("internal", "Place search failed", {
            status: response.status,
            upstream: upstreamMessage,
          });
        }
        throw new HttpsError("internal", "Place search failed", {
          status: response.status,
          upstream: upstreamMessage,
        });
      }

      const predictions = (data.suggestions || [])
        .map((item) => item.placePrediction)
        .filter(Boolean)
        .slice(0, 7)
        .map((item) => ({
          placeId: item.placeId || "",
          description: item.text?.text || "",
          mainText: item.structuredFormat?.mainText?.text || "",
          secondaryText: item.structuredFormat?.secondaryText?.text || "",
        }))
        .filter((item) => item.placeId.length > 0);

      return { predictions };
    } catch (error) {
      console.error("Maps API Error:", error?.response?.data || error?.message || error);
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", "Place search failed");
    }
  }
);

exports.resolvePlaceLocation = onCall(
  {
    enforceAppCheck: false,
    cors: true,
    secrets: [MAPS_GEOCODING_SERVER_API_KEY],
  },
  async (request) => {
    const rawPlaceId = String(request.data?.placeId || "").trim();
    if (!rawPlaceId) {
      throw new HttpsError("invalid-argument", "placeId is required");
    }
    const placeId = rawPlaceId.startsWith("places/")
      ? rawPlaceId.substring("places/".length)
      : rawPlaceId;
    const placeResource = `places/${placeId}`;

    const apiKey = requireSecret(
      MAPS_GEOCODING_SERVER_API_KEY,
      "Place resolver service is not configured."
    );

    const sessionToken = String(request.data?.sessionToken || "").trim();
    const url =
      `https://places.googleapis.com/v1/${placeResource}` +
      `?languageCode=en&regionCode=IN` +
      (sessionToken ? `&sessionToken=${encodeURIComponent(sessionToken)}` : "");

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "id,displayName.text,formattedAddress,location,addressComponents",
        },
      });
      const data = await response.json();

      if (!response.ok || !data) {
        const upstreamMessage = data?.error?.message || "Unknown Places API error";
        console.error("Maps API Error:", data || upstreamMessage);
        throw new HttpsError("internal", "Place details lookup failed", {
          status: response.status,
          upstream: upstreamMessage,
        });
      }

      const result = data;
      const location = result.location;
      if (!location || typeof location.latitude !== "number" || typeof location.longitude !== "number") {
        throw new HttpsError("internal", "Place details missing coordinates");
      }

      const components = mapAddressComponents(result.addressComponents || []);
      const payload = buildGeocodePayload(
        {
          formatted_address: result.formattedAddress || "",
        },
        components
      );

      return {
        placeId: result.id || placeId,
        name: result.displayName?.text || "",
        latitude: location.latitude,
        longitude: location.longitude,
        formattedAddress: result.formattedAddress || payload.formatted || payload.address,
        address: payload.address,
        components: payload.components,
      };
    } catch (error) {
      console.error("Maps API Error:", error?.response?.data || error?.message || error);
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", "Place details lookup failed");
    }
  }
);
