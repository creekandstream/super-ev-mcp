import { z } from "zod";
import { REQUEST_TIMEOUT_MS, UserError } from "./config.js";

const text = z.string().trim().min(1);
const photonResponse = z.object({
  features: z.array(z.object({ properties: z.object({
    name: text,
    housenumber: text,
    street: text,
    city: text,
    state: text.optional(),
    postcode: text.optional(),
    country: text.optional(),
  }).partial() })),
});

export async function navigationAddress(destination: string): Promise<string> {
  const [firstPart] = destination.split(",");
  // Recognize numbered street addresses, including unit numbers and street-first formats.
  if (/^\d+[a-z]?(?:-\d+[a-z]?)?\s+\S/i.test(firstPart) ||
      /^\D+\s+\d+[a-z]?(?:-\d+[a-z]?)?$/i.test(firstPart) && destination.includes(",")) {
    return destination;
  }

  const url = new URL("https://photon.komoot.io/api/");
  url.search = new URLSearchParams({ q: destination, limit: "10", lang: "en" }).toString();
  let result: z.infer<typeof photonResponse> | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "error" });
      if (!response.ok) break;
      result = photonResponse.parse(await response.json());
      break;
    } catch (error) {
      if (!(error instanceof Error &&
          (error instanceof TypeError || error.name === "AbortError" || error.name === "TimeoutError"))) break;
    }
  }
  if (!result) {
    throw new UserError("Place lookup is unavailable. Try again or pass a full street address.");
  }

  const search = firstPart.trim().toLowerCase();
  const addresses = new Set<string>();
  for (const { properties: place } of result.features) {
    if (!place.housenumber || !place.street || !place.city) continue;
    const name = place.name?.toLowerCase();
    if (name && (name === search || search.startsWith(name + " ") ||
        name.startsWith(search + " ") && !destination.includes(","))) {
      addresses.add([
        `${place.housenumber} ${place.street}`, place.city,
        [place.state, place.postcode].filter(Boolean).join(" "), place.country,
      ].filter(Boolean).join(", "));
    }
  }
  if (addresses.size > 1) {
    throw new UserError("Several addresses match this place. Add the city, neighborhood, or street to identify the location.");
  }
  const [address] = addresses;
  if (address) return address;
  throw new UserError("No street address matched this place. Add a location such as the city or pass a full street address.");
}
