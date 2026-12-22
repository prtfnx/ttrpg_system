declare module 'virtual:ttrpg-chat-delivery-validator' {
  const validate: import('ajv').ValidateFunction<import('./lib/websocket/chat.generated').ChatDeliveryData>;
  export default validate;
}

declare module 'virtual:ttrpg-message-validator' {
  const validate: import('ajv').ValidateFunction;
  export default validate;
}

declare module 'virtual:ttrpg-text-sprite-validator' {
  import type { ValidateFunction } from 'ajv';
  const validate: ValidateFunction;
  export default validate;
}
