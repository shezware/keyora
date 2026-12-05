// Sipariş durumları ve kargo firmaları için ortak Türkçe etiketler.
export const ORDER_STATUS = {
  payment_pending: 'Ödeme bekleniyor',
  paid: 'Ödendi',
  preparing: 'Hazırlanıyor',
  shipped: 'Kargoda',
  delivered: 'Teslim edildi',
  cancelled: 'İptal edildi',
  expired: 'Süresi doldu',
};

export const SHIPPING_COMPANY = {
  yurtici: 'Yurtiçi Kargo', mng: 'MNG Kargo', ptt: 'PTT Kargo', aras: 'Aras Kargo', surat: 'Sürat Kargo',
  ups: 'UPS', fedex: 'FedEx', dhl: 'DHL', tnt: 'TNT', pts: 'PTS', aramex: 'Aramex', interGlobal: 'InterGlobal', other: 'Diğer',
};

export const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const kurusToTry = value => new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format((Number(value) || 0) / 100);

export const formatDate = value => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
};

// Yalnızca Shopier'e ait https bağlantıları ödeme bağlantısı olarak gösterilir.
export function shopierUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['shopier.com', 'www.shopier.com'].includes(url.hostname) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export const itemSummary = items => (Array.isArray(items) ? items : [])
  .map(item => `${item.name || item.id} × ${item.qty}${[item.color, item.sw, item.connection].filter(Boolean).length ? ' (' + [item.color, item.sw, item.connection].filter(Boolean).join(' / ') + ')' : ''}`)
  .join(', ');
