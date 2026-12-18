// WebSocket manager and utilities
export { WebSocketManager } from './WebSocketManager';
export { WebSocketProvider, useWebSocket, useOptionalWebSocket, useWebSocketSubscription, useOptionalWebSocketSubscription } from './WebSocketProvider';
export type { WebSocketContextType } from './WebSocketProvider';

// Export types
export type {
  WebSocketConfig,
  WebSocketConnectionState,
  WebSocketMessage,
  WebSocketEventType,
  CommentEvent,
  LikeEvent,
  ViewCountEvent,
  NotificationEvent,
  PresenceEvent
} from '../../interfaces/websocket';