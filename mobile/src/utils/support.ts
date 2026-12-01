const supportPhone = process.env.EXPO_PUBLIC_SUPPORT_WHATSAPP?.replace(/[^0-9]/g, '') || '255750333572';

export const supportWhatsApp = 'https://wa.me/' + supportPhone + '?text=' +
  encodeURIComponent('Habari Vifani Digital, nahitaji msaada kuhusu Vifani Jamii.');
export const supportWhatsAppLabel = '+' + supportPhone;
