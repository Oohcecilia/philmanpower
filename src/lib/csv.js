/**
 * CSV parsing and contact-column mapping.
 *
 * Used by the admin import wizard to build a preview in the browser. The
 * server re-validates every row and performs duplicate detection, so this
 * module only has to be forgiving about formatting – not authoritative.
 */

export function normalizeHeader(header) {
  return String(header || '')
    .toLowerCase()
    .replace(/^\uFEFF/, '')
    .replace(/[^a-z0-9]/g, '');
}

const FIELD_ALIASES = {
  name: ['name', 'fullname', 'contactname', 'contact', 'person', 'displayname'],
  first_name: ['firstname', 'givenname', 'forename'],
  last_name: ['lastname', 'surname', 'familyname'],
  email: ['email', 'emailaddress', 'mail', 'mailaddress'],
  company: ['company', 'companyname', 'organization', 'organisation', 'employer', 'firm'],
  position: ['position', 'role', 'jobtitle', 'title', 'designation'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone', 'tel', 'cell'],
  department: ['department', 'dept', 'team', 'division'],
};

/** Count candidate delimiters outside quoted sections of the first line. */
function detectDelimiter(text) {
  const candidates = [',', ';', '\t'];
  const counts = new Map(candidates.map((c) => [c, 0]));
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      if (inQuotes && text[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && (char === '\n' || char === '\r')) {
      break;
    } else if (!inQuotes && counts.has(char)) {
      counts.set(char, counts.get(char) + 1);
    }
  }

  let best = ',';
  let bestCount = 0;
  for (const [delimiter, count] of counts) {
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parse RFC-4180-ish CSV: quoted fields, escaped quotes, embedded newlines,
 * CRLF and an optional UTF-8 BOM.
 */
export function parseCsv(text) {
  const input = String(text || '').replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(input);
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && field === '') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  const nonEmpty = records.filter((r) => r.some((cell) => String(cell).trim() !== ''));
  if (nonEmpty.length === 0) return { headers: [], rows: [], delimiter };

  const headers = nonEmpty[0].map((h) => String(h).trim());
  const rows = nonEmpty.slice(1).map((r) => headers.map((_, index) => String(r[index] ?? '')));
  return { headers, rows, delimiter };
}

/**
 * Suggest a column mapping. Returns indexes into `headers` (or 'combine' for
 * the Name field when only First/Last name columns exist).
 */
export function suggestMapping(headers) {
  const normalized = headers.map(normalizeHeader);
  const mapping = {
    name: '',
    first_name: '',
    last_name: '',
    email: '',
    company: '',
    position: '',
    phone: '',
    department: '',
  };

  const find = (keys) => {
    for (const key of keys) {
      const index = normalized.indexOf(key);
      if (index !== -1) return index;
    }
    return '';
  };

  for (const field of Object.keys(FIELD_ALIASES)) {
    mapping[field] = find(FIELD_ALIASES[field]);
  }

  if (mapping.name === '' && (mapping.first_name !== '' || mapping.last_name !== '')) {
    mapping.name = 'combine';
  }
  return mapping;
}

function cell(row, index) {
  if (index === '' || index === null || index === undefined) return '';
  const value = row[Number(index)];
  return value === undefined || value === null ? '' : String(value).trim();
}

/** Turn raw CSV rows into the payload shape accepted by the import API. */
export function rowsToContacts(headers, rows, mapping) {
  const knownIndexes = new Set(
    ['first_name', 'last_name', 'email', 'company', 'position', 'phone', 'department']
      .map((key) => mapping[key])
      .filter((value) => value !== '' && value !== undefined && value !== null)
      .map(Number)
  );

  return rows.map((row, index) => {
    let name = cell(row, mapping.name);
    if (mapping.name === 'combine') {
      name = [cell(row, mapping.first_name), cell(row, mapping.last_name)]
        .filter(Boolean)
        .join(' ')
        .trim();
    }

    const custom_fields = {};
    headers.forEach((header, columnIndex) => {
      if (!header || knownIndexes.has(columnIndex)) return;
      if (mapping.name !== 'combine' && Number(mapping.name) === columnIndex) return;
      const value = String(row[columnIndex] ?? '').trim();
      if (value) custom_fields[header] = value;
    });

    return {
      row_number: index + 2,
      name,
      email: cell(row, mapping.email),
      company: cell(row, mapping.company),
      position: cell(row, mapping.position),
      phone: cell(row, mapping.phone),
      department: cell(row, mapping.department),
      custom_fields,
    };
  });
}

export function defaultGroupName(filename) {
  const base = String(filename || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return base || 'Imported contacts';
}
