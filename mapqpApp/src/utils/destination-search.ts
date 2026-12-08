import type { Building } from "./map-logic";

const numbers: Record<string, number> = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40,
  fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

function normalize(value: string): string {
  const words = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/);
  const result: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (numbers[words[i]] === undefined) {
      result.push(words[i]);
      continue;
    }
    const parts: number[] = [];
    while (i < words.length && (numbers[words[i]] !== undefined || words[i] === "hundred")) {
      if (words[i] === "hundred" && parts.length) parts[parts.length - 1] *= 100;
      else if (numbers[words[i]] !== undefined) parts.push(numbers[words[i]]);
      i++;
    }
    i--;
    // Speech engines may transcribe 454 as "four fifty four" or "four five four".
    if (parts.length > 1 && parts[0] < 10) {
      result.push(String(parts[0]) + (parts.slice(1).every((n) => n < 10)
        ? parts.slice(1).join("") : String(parts.slice(1).reduce((a, b) => a + b, 0))));
    } else {
      result.push(String(parts.reduce((a, b) => a + b, 0)));
    }
  }
  return result.join(" ");
}

export function searchDestinations(buildings: Building[], query: string): Building[] {
  const terms = normalize(query).split(" ").filter((term) => term && !["room", "in", "at"].includes(term));
  if (!terms.length) return [];
  return buildings.filter((building) => {
    const parent = building.indoorBuildingId
      ? buildings.find((candidate) => candidate.id === building.indoorBuildingId)
      : undefined;
    const text = normalize(`${building.name} ${parent?.name ?? ""} ${building.indoorFloor ?? ""}`);
    return terms.every((term) => text.includes(term));
  });
}
