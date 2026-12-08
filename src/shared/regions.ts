// Справочник регионов (24): 36 регионов, составы согласованы соискателем. Генерируется из docs/24-regions.md —
// правка состава делается там и здесь вместе. Состав у конкретного человека — справочник с его правками (regionEdits).

export interface Region {
  key: string;
  /** Как регион показан соискателю. */
  name: string;
  /** Как регион пишут в вакансиях и как его может назвать соискатель. */
  names: string[];
  countries: string[];
}

export const REGIONS: Region[] = [
  { key: "eu", name: "ЕС", names: ["EU", "European Union", "Европейский союз"], countries: ["AT", "BE", "BG", "HU", "DE", "GR", "DK", "IE", "ES", "IT", "CY", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "FI", "FR", "HR", "CZ", "SE", "EE"] },
  { key: "schengen", name: "Шенгенская зона", names: ["Schengen"], countries: ["AT", "BE", "BG", "HU", "DE", "GR", "DK", "IS", "ES", "IT", "LV", "LT", "LI", "LU", "MT", "NL", "NO", "PL", "PT", "RO", "SK", "SI", "FI", "FR", "HR", "CZ", "CH", "SE", "EE"] },
  { key: "eea", name: "ЕЭЗ", names: ["EEA", "Европейская экономическая зона"], countries: ["AT", "BE", "BG", "HU", "DE", "GR", "DK", "IE", "ES", "IT", "CY", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "FI", "FR", "HR", "CZ", "SE", "EE", "IS", "LI", "NO"] },
  { key: "efta", name: "ЕАСТ", names: ["EFTA", "Европейская ассоциация свободной торговли"], countries: ["IS", "LI", "NO", "CH"] },
  { key: "gcc", name: "Страны Персидского залива", names: ["GCC", "Gulf"], countries: ["BH", "QA", "KW", "AE", "OM", "SA"] },
  { key: "cis", name: "СНГ", names: ["CIS"], countries: ["AZ", "AM", "BY", "GE", "KZ", "KG", "MD", "RU", "TJ", "TM", "UZ", "UA"] },
  { key: "eaeu", name: "ЕАЭС", names: ["EAEU", "Евразийский экономический союз"], countries: ["AM", "BY", "KZ", "KG", "RU"] },
  { key: "asean", name: "АСЕАН", names: ["ASEAN"], countries: ["BN", "TL", "VN", "ID", "KH", "LA", "MY", "MM", "SG", "TH", "PH"] },
  { key: "emea", name: "EMEA", names: ["EMEA", "Европа, Ближний Восток и Африка"], countries: ["AT", "AL", "AD", "BY", "BE", "BG", "BA", "VA", "GB", "HU", "DE", "GR", "DK", "IE", "IS", "ES", "IT", "CY", "XK", "LV", "LT", "LI", "LU", "MT", "MD", "MC", "NL", "NO", "PL", "PT", "RU", "RO", "SM", "MK", "RS", "SK", "SI", "UA", "FI", "FR", "HR", "ME", "CZ", "CH", "SE", "EE", "AZ", "AM", "GE", "KZ", "KG", "TJ", "TM", "UZ", "BH", "EG", "IL", "JO", "IQ", "IR", "YE", "QA", "KW", "LB", "AE", "OM", "PS", "SA", "SY", "TR", "DZ", "AO", "BJ", "BW", "BF", "BI", "GA", "GM", "GH", "GN", "GW", "DJ", "CD", "ZM", "ZW", "CV", "CM", "KE", "KM", "CI", "LS", "LR", "LY", "MU", "MR", "MG", "MW", "ML", "MA", "MZ", "NA", "NE", "NG", "CG", "RW", "ST", "SC", "SN", "SO", "SD", "SL", "TZ", "TG", "TN", "UG", "CF", "TD", "GQ", "ER", "SZ", "ET", "ZA", "SS"] },
  { key: "apac", name: "APAC", names: ["APAC", "Asia-Pacific", "Азиатско-Тихоокеанский регион"], countries: ["HK", "CN", "MO", "MN", "KP", "TW", "KR", "JP", "BN", "TL", "VN", "ID", "KH", "LA", "MY", "MM", "SG", "TH", "PH", "AF", "BD", "BT", "IN", "MV", "NP", "PK", "LK", "AU", "VU", "KI", "MH", "FM", "NR", "NZ", "PW", "PG", "WS", "SB", "TO", "TV", "FJ"] },
  { key: "latam", name: "LATAM", names: ["LATAM", "Latin America", "Латинская Америка"], countries: ["AR", "BZ", "BO", "BR", "VE", "HT", "GY", "GT", "HN", "DO", "CO", "CR", "CU", "MX", "NI", "PA", "PY", "PE", "SV", "SR", "UY", "CL", "EC"] },
  { key: "na", name: "NA", names: ["NA", "NORAM", "North America", "Северная Америка"], countries: ["CA", "US"] },
  { key: "amer", name: "AMER", names: ["AMER", "Americas", "обе Америки"], countries: ["CA", "US", "AR", "BZ", "BO", "BR", "VE", "HT", "GY", "GT", "HN", "DO", "CO", "CR", "CU", "MX", "NI", "PA", "PY", "PE", "SV", "SR", "UY", "CL", "EC", "AG", "BS", "BB", "GD", "DM", "VC", "KN", "LC", "TT", "JM"] },
  { key: "dach", name: "DACH", names: ["DACH"], countries: ["AT", "DE", "CH"] },
  { key: "nordics", name: "Северные страны", names: ["Nordics", "Nordic countries"], countries: ["DK", "IS", "NO", "FI", "SE"] },
  { key: "benelux", name: "Бенилюкс", names: ["Benelux"], countries: ["BE", "LU", "NL"] },
  { key: "baltics", name: "Прибалтика", names: ["Baltics", "Baltic states"], countries: ["LV", "LT", "EE"] },
  { key: "cee", name: "CEE", names: ["CEE", "Центральная и Восточная Европа"], countries: ["AL", "BG", "BA", "HU", "XK", "LV", "LT", "MD", "PL", "RO", "MK", "RS", "SK", "SI", "UA", "HR", "ME", "CZ", "EE"] },
  { key: "mena", name: "MENA", names: ["MENA", "Ближний Восток и Северная Африка"], countries: ["BH", "EG", "IL", "JO", "IQ", "IR", "YE", "QA", "KW", "LB", "AE", "OM", "PS", "SA", "SY", "TR", "DZ", "LY", "MA", "SD", "TN"] },
  { key: "balkans", name: "Балканы", names: ["Balkans"], countries: ["AL", "BG", "BA", "GR", "XK", "RO", "MK", "RS", "SI", "TR", "HR", "ME"] },
  { key: "western_balkans", name: "Западные Балканы", names: ["Western Balkans"], countries: ["AL", "BA", "XK", "MK", "RS", "ME"] },
  { key: "uki", name: "UK&I", names: ["UK&I", "UKI", "Великобритания и Ирландия"], countries: ["GB", "IE"] },
  { key: "anz", name: "ANZ", names: ["ANZ", "Австралия и Новая Зеландия"], countries: ["AU", "NZ"] },
  { key: "europe", name: "Европа", names: ["Europe"], countries: ["AT", "AL", "AD", "BY", "BE", "BG", "BA", "VA", "GB", "HU", "DE", "GR", "DK", "IE", "IS", "ES", "IT", "CY", "XK", "LV", "LT", "LI", "LU", "MT", "MD", "MC", "NL", "NO", "PL", "PT", "RU", "RO", "SM", "MK", "RS", "SK", "SI", "UA", "FI", "FR", "HR", "ME", "CZ", "CH", "SE", "EE"] },
  { key: "western_europe", name: "Западная Европа", names: ["Western Europe"], countries: ["AT", "BE", "GB", "DE", "IE", "LI", "LU", "MC", "NL", "FR", "CH"] },
  { key: "northern_europe", name: "Северная Европа", names: ["Northern Europe"], countries: ["GB", "DK", "IE", "IS", "LV", "LT", "NO", "FI", "SE", "EE"] },
  { key: "southern_europe", name: "Южная Европа", names: ["Southern Europe"], countries: ["AL", "AD", "BA", "VA", "GR", "ES", "IT", "CY", "XK", "MT", "PT", "SM", "MK", "RS", "SI", "HR", "ME"] },
  { key: "eastern_europe", name: "Восточная Европа", names: ["Eastern Europe"], countries: ["BY", "BG", "HU", "LV", "LT", "MD", "PL", "RU", "RO", "SK", "UA", "CZ", "EE"] },
  { key: "caucasus", name: "Кавказ", names: ["Caucasus"], countries: ["AZ", "AM", "GE"] },
  { key: "central_asia", name: "Центральная Азия", names: ["Central Asia"], countries: ["KZ", "KG", "TJ", "TM", "UZ"] },
  { key: "middle_east", name: "Ближний Восток", names: ["Middle East", "ME"], countries: ["BH", "EG", "IL", "JO", "IQ", "IR", "YE", "QA", "KW", "LB", "AE", "OM", "PS", "SA", "SY", "TR"] },
  { key: "north_africa", name: "Северная Африка", names: ["North Africa"], countries: ["DZ", "EG", "LY", "MA", "SD", "TN"] },
  { key: "south_asia", name: "Южная Азия", names: ["South Asia"], countries: ["AF", "BD", "BT", "IN", "MV", "NP", "PK", "LK"] },
  { key: "southeast_asia", name: "Юго-Восточная Азия", names: ["SEA", "Southeast Asia"], countries: ["BN", "TL", "VN", "ID", "KH", "LA", "MY", "MM", "SG", "TH", "PH"] },
  { key: "east_asia", name: "Восточная Азия", names: ["East Asia"], countries: ["HK", "CN", "MO", "MN", "KP", "TW", "KR", "JP"] },
  { key: "oceania", name: "Океания", names: ["Oceania"], countries: ["AU", "VU", "KI", "MH", "FM", "NR", "NZ", "PW", "PG", "WS", "SB", "TO", "TV", "FJ"] },
];
