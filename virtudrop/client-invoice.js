/*
 * Client invoices: turns an order into a one-page PDF invoice in the client's
 * own style. Switched on for YD Harvest first (see generateInvoice in
 * business-dashboard.js). The page is drawn straight into the PDF, so the text
 * stays sharp and can be selected.
 */

const JSPDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
const ASSET_VERSION = '20261209-1';
const INK = [46, 83, 48]; // #2E5330, the green used all through their invoice

const assetUrl = name => new URL(`invoice-assets/${name}?v=${ASSET_VERSION}`, import.meta.url).href;

let jsPdfPromise = null;
function loadJsPdf() {
  if (window.jspdf?.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
  if (!jsPdfPromise) {
    jsPdfPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = JSPDF_URL;
      script.onload = () => (window.jspdf?.jsPDF ? resolve(window.jspdf.jsPDF) : reject(new Error('The PDF tool did not start.')));
      script.onerror = () => { jsPdfPromise = null; reject(new Error('The PDF tool could not be loaded. Check your connection and try again.')); };
      document.head.appendChild(script);
    });
  }
  return jsPdfPromise;
}

async function fetchBlob(name) {
  const response = await fetch(assetUrl(name));
  if (!response.ok) throw new Error(`Invoice file ${name} could not be loaded.`);
  return response.blob();
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// The font files go into the PDF as plain base64 (the part of a data URL after the comma).
const fileBase64 = async name => (await blobToDataUrl(await fetchBlob(name))).split(',')[1];
const imageDataUrl = async name => blobToDataUrl(await fetchBlob(name));

const money = value => '$' + Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unitMoney = value => '$' + (Number.isInteger(Number(value))
  ? Number(value).toLocaleString('en-US')
  : Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

const cents = value => Math.round(Number(value || 0) * 100);

/*
 * Works out the invoice lines from what an order stores: one line of item text
 * such as "La Manta Soil x2, Soil Bucket" and a single package total. Each item
 * is matched to the client's catalogue to get its unit price. If the names or
 * prices no longer add up to the order's package total, the items are shown as
 * one line with the package total, so the invoice always agrees with the order.
 */
export function buildInvoiceLines({ itemText, packageValue, transport, catalog = [] }) {
  const lines = [];
  const text = String(itemText || '').trim();
  const total = Number(packageValue || 0);

  const parts = text.split(/\s*,\s*/).filter(Boolean).map(part => {
    const match = part.match(/^(.*?)(?:\s+x\s*(\d+))?$/i);
    return { name: (match?.[1] || part).trim(), quantity: Math.max(parseInt(match?.[2], 10) || 1, 1) };
  });

  const priced = parts.map(part => {
    const item = catalog.find(row => String(row.name || '').trim().toLowerCase() === part.name.toLowerCase());
    return item ? { ...part, unitPrice: Number(item.cost || 0) } : null;
  });
  const allMatched = parts.length > 0 && priced.every(Boolean);
  const catalogSum = allMatched ? priced.reduce((sum, part) => sum + cents(part.unitPrice) * part.quantity, 0) : null;

  if (allMatched && catalogSum === cents(total)) {
    priced.forEach(part => lines.push({
      description: part.name,
      quantity: part.quantity,
      unitPrice: part.unitPrice,
      amount: part.unitPrice * part.quantity
    }));
  } else if (parts.length === 1 && total > 0) {
    // One item: the unit price is the package total shared across the quantity.
    const only = parts[0];
    lines.push({
      description: only.name,
      quantity: only.quantity,
      unitPrice: total / only.quantity,
      amount: total
    });
  } else if (total > 0 || text) {
    lines.push({ description: text || 'Items', quantity: null, unitPrice: null, amount: total });
  }

  if (Number(transport) > 0) {
    lines.push({ description: 'Delivery', quantity: null, unitPrice: Number(transport), amount: Number(transport) });
  }
  return lines;
}

/*
 * invoice = {
 *   invoiceNumber, invoiceDate (Date), customerName, reference,
 *   lines: [{ description, quantity, unitPrice, amount }], amountDue
 * }
 */
export async function makeInvoicePdf(invoice) {
  const [JsPdf, regular, bold, leafTop, leafBottom, logo] = await Promise.all([
    loadJsPdf(),
    fileBase64('QuattrocentoSans-Regular.ttf'),
    fileBase64('QuattrocentoSans-Bold.ttf'),
    imageDataUrl('leaf-top-left.png'),
    imageDataUrl('leaf-bottom-right.png'),
    imageDataUrl('yd-harvest-logo.png')
  ]);

  const doc = new JsPdf({ unit: 'pt', format: 'letter' });
  doc.addFileToVFS('QuattrocentoSans-Regular.ttf', regular);
  doc.addFont('QuattrocentoSans-Regular.ttf', 'QuattrocentoSans', 'normal');
  doc.addFileToVFS('QuattrocentoSans-Bold.ttf', bold);
  doc.addFont('QuattrocentoSans-Bold.ttf', 'QuattrocentoSans', 'bold');

  const text = (value, x, y, { style = 'normal', size = 10, align = 'left' } = {}) => {
    doc.setFont('QuattrocentoSans', style);
    doc.setFontSize(size);
    doc.setTextColor(...INK);
    doc.text(String(value), x, y, { align });
  };
  const rule = (x1, x2, y, width, color = [0, 0, 0]) => {
    doc.setDrawColor(...color);
    doc.setLineWidth(width);
    doc.line(x1, y, x2, y);
  };

  // Decoration and logo sit behind the text.
  doc.addImage(leafTop, 'PNG', -31, 82, 129, 110);
  doc.addImage(leafBottom, 'PNG', 379, 398, 228, 134);
  doc.addImage(logo, 'PNG', 438, 34, 104, 104);

  // Heading and customer
  text('INVOICE', 78, 99, { size: 22 });
  text(invoice.customerName || '', 89, 123, { style: 'bold' });

  // Invoice details
  const detailsX = 282;
  const dateText = (invoice.invoiceDate instanceof Date ? invoice.invoiceDate : new Date(invoice.invoiceDate))
    .toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  text('Invoice Date', detailsX, 88, { style: 'bold' });
  text(dateText, detailsX, 99);
  text('Invoice Number', detailsX, 118, { style: 'bold' });
  text(invoice.invoiceNumber, detailsX, 129);
  text('Reference', detailsX, 148, { style: 'bold' });
  text(invoice.reference || '', detailsX, 159);

  // Table
  const left = 72, right = 539, qtyX = 290, unitX = 372, taxX = 431;
  text('Description', left, 223, { style: 'bold' });
  text('Quantity', qtyX, 223, { style: 'bold', align: 'right' });
  text('Unit Price', unitX, 223, { style: 'bold', align: 'right' });
  text('Tax', taxX, 223, { style: 'bold', align: 'right' });
  text('Amount', right, 223, { style: 'bold', align: 'right' });
  rule(left, right, 229.5, 1.4);

  let y = 241;
  const pitch = 15.4;
  invoice.lines.forEach(line => {
    doc.setFont('QuattrocentoSans', 'normal');
    doc.setFontSize(10);
    const wrapped = doc.splitTextToSize(line.description || '', 165);
    wrapped.forEach((piece, index) => text(piece, left, y + index * 12));
    if (line.quantity != null) text(line.quantity, qtyX, y, { align: 'right' });
    if (line.unitPrice != null) text(unitMoney(line.unitPrice), unitX, y, { align: 'right' });
    text(money(line.amount), right, y, { align: 'right' });
    const rowEnd = y + (wrapped.length - 1) * 12 + 6;
    rule(left, right, rowEnd, 0.5, [204, 204, 204]);
    y = rowEnd + pitch - 6;
  });

  const subtotal = invoice.lines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  text('Subtotal', taxX, y, { align: 'right' });
  text(money(subtotal), right, y, { align: 'right' });
  rule(qtyX + 0.4, right, y + 12, 0.6);
  text('Invoice Total', taxX, y + 24, { align: 'right' });
  text(money(subtotal), right, y + 24, { align: 'right' });
  rule(qtyX + 0.4, right, y + 45, 1.4);
  text('Amount Due', taxX, y + 56, { style: 'bold', align: 'right' });
  text(money(invoice.amountDue), right, y + 56, { style: 'bold', align: 'right' });

  // Tear-off line and footer
  doc.setLineDashPattern([6, 4], 0);
  rule(left, 535, 569, 1);
  doc.setLineDashPattern([], 0);

  text('Thank you for your purchase!', 77, 630, { size: 10 });
  text('Follow/like our pages:', 77, 643, { size: 10 });
  text('IG: ', 77, 656, { size: 10 });
  const igWidth = doc.getTextWidth('IG: ');
  text('@ydharvest', 77 + igWidth, 656, { style: 'bold', size: 10 });
  const handleEnd = 77 + igWidth + doc.getTextWidth('@ydharvest');
  text(' • Facebook: ', handleEnd, 656, { size: 10 });
  const fbStart = handleEnd + doc.getTextWidth(' • Facebook: ');
  text('YD Harvest Ltd', fbStart, 656, { style: 'bold', size: 10 });
  text('Reach us at ', 77, 669, { size: 10 });
  text('868-470-3704', 77 + doc.getTextWidth('Reach us at '), 669, { style: 'bold', size: 10 });

  text('Customer', 315, 631, { style: 'bold' });
  text(invoice.customerName || '', 391, 631);
  text('Invoice Number', 315, 647, { style: 'bold' });
  text(invoice.invoiceNumber, 391, 647);

  return doc;
}
