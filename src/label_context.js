const { label_store } = require('#platform');

// İstek bazlı label'ları (key-value) çağrı ağacı boyunca taşıyan bağlam. Amacı: çağıran
// projenin her HTTP çağrısına elle label geçmeden, bir üst katmandan (ör. bir SDK'nın
// facade wrapper'ı) tek noktadan label enjekte edebilmesi.
//
// Bir istek başladığında (adapter'ın `request` event'ini ürettiği anda) aktif olan
// `with_labels` bağlamındaki label'lar, `create_inspector({ labels })` ve isteğe özel
// label'larla birleştirilir (bkz. create_inspector.js). Key başına tek value: iç içe
// `with_labels`'ta aynı key için içteki (daha yakın) kazanır.
//
// Bağlamın kendisi çalışma zamanına göre değişir (bkz. platform/node.js ve platform/universal.js).
const with_labels = ( labels, fn ) => label_store.run({ ...label_store.current(), ...labels }, fn);

const current_labels = () => label_store.current();

module.exports = { with_labels, current_labels };
