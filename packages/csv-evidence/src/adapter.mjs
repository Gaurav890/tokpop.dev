import options from '../fixtures/options.json' with { type: 'json' };
import { Readable } from 'node:stream';

const maxBytes = options.max_bytes;
const maxRows = options.max_rows;
class CsvError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function decode(chunks) {
  if (!Array.isArray(chunks) || chunks.length > options.max_chunks) throw new CsvError('LIMIT');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const strings = [];
  let size = 0;
  for (const encoded of chunks) {
    if (typeof encoded !== 'string' || encoded.length > maxBytes * 2) throw new CsvError('LIMIT');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new CsvError('UTF8');
    size += bytes.length;
    if (size > maxBytes) throw new CsvError('LIMIT');
    strings.push(decoder.decode(bytes, { stream: true }));
  }
  strings.push(decoder.decode());
  return strings.filter(Boolean);
}

/** Only encoded input chunks cross the candidate boundary. The grader owns all oracles. */
export async function adaptCsv(candidate, library, chunks) {
  let parts;
  try {
    parts = decode(chunks);
  } catch (e) {
    return { error: e instanceof CsvError ? e.code : 'UTF8' };
  }
  let headers;
  const rows = [];
  function row(fields) {
    if (!Array.isArray(fields) || fields.length > options.max_columns || rows.length >= maxRows)
      throw new CsvError('LIMIT');
    if (!headers) {
      if (fields.some((v) => typeof v !== 'string' || !v.length) || new Set(fields).size !== fields.length)
        throw new CsvError('HEADER');
      headers = fields;
    } else {
      if (fields.length !== headers.length) throw new CsvError('ROW_SHAPE');
      rows.push(Object.fromEntries(headers.map((name, i) => [name, fields[i]])));
    }
  }
  try {
    const source = Readable.from(parts);
    if (candidate === 'papaparse') {
      await new Promise((resolve, reject) => {
        // Pin the record separator even when the first input chunk ends inside CRLF.
        const newline = /\r?\n/.exec(parts.join(''))?.[0] ?? '\n';
        library.parse(source, {
          delimiter: options.delimiter,
          newline,
          dynamicTyping: false,
          skipEmptyLines: false,
          step(result, parser) {
            try {
              if (result.errors.length) throw new CsvError('MALFORMED_CSV');
              row(result.data);
            } catch (error) {
              reject(error);
              parser.abort();
            }
          },
          complete: resolve,
          error: reject,
        });
      });
    } else {
      let parser;
      if (candidate === 'csv-parse')
        parser = library.parse({ cast: false, relax_column_count: true, record_delimiter: ['\r\n', '\n'] });
      else if (candidate === '@fast-csv/parse')
        parser = library.parse({ headers: false, trim: false, ignoreEmpty: false });
      else throw new TypeError('Unsupported adapter.');
      try {
        for await (const fields of source.pipe(parser)) row(fields);
      } finally {
        source.destroy();
        parser.destroy();
      }
    }
    return headers ? { rows } : { error: 'HEADER' };
  } catch (error) {
    if (!['csv-parse', '@fast-csv/parse', 'papaparse'].includes(candidate)) throw error;
    return { error: error instanceof CsvError ? error.code : 'MALFORMED_CSV' };
  }
}
