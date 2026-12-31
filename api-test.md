# API endpoints

Base URL: `http://localhost:5000`

All `/api/v1` routes marked **Auth** require `Authorization: Bearer <Firebase ID token>`. Routes marked **Public** do not require authentication. Route access can still require a specific customer, Admin, Manager, cook, cashier, or other staff membership.

## System and authentication

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/` | Public |
| `GET` | `/api/health` | Public |
| `GET` | `/api/v1/auth/me` | Auth |

## Users

| Method | Endpoint | Access |
| --- | --- | --- |
| `POST` | `/api/v1/users/sync` | Auth |
| `GET` | `/api/v1/users/me` | Auth |
| `GET` | `/api/v1/users/me/memberships` | Auth |
| `PATCH` | `/api/v1/users/me` | Auth |

## Restaurants

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants` | Public |
| `GET` | `/api/v1/restaurants/:id` | Public |
| `GET` | `/api/v1/restaurants/:id/public-branches` | Public |
| `GET` | `/api/v1/restaurants/:id/branches` | Auth |
| `PATCH` | `/api/v1/restaurants/:id` | Auth; authorized restaurant staff |

## Branches, tables, and branch menu

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants/:restaurantId/branches` | Auth; authorized restaurant staff |
| `POST` | `/api/v1/restaurants/:restaurantId/branches` | Auth; authorized restaurant staff |
| `PATCH` | `/api/v1/branches/:id` | Auth; branch manager or Admin |
| `DELETE` | `/api/v1/branches/:id` | Auth; branch manager or Admin |
| `GET` | `/api/v1/branches/:branchId/tables` | Auth; branch manager or Admin |
| `POST` | `/api/v1/branches/:branchId/tables` | Auth; branch manager or Admin |
| `PATCH` | `/api/v1/tables/:id` | Auth; branch manager or Admin |
| `DELETE` | `/api/v1/tables/:id` | Auth; branch manager or Admin |
| `GET` | `/api/v1/tables/qr/:token` | Public |
| `POST` | `/api/v1/branches/:branchId/menu-items` | Auth; branch manager or Admin |
| `PATCH` | `/api/v1/branches/:branchId/menu-items/:menuItemId` | Auth; branch manager or Admin |

## Menu and categories

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/menu` | Public |
| `GET` | `/api/v1/menu/:id` | Public |
| `POST` | `/api/v1/menu` | Auth; authorized staff |
| `GET` | `/api/v1/categories` | Public |
| `POST` | `/api/v1/categories` | Auth; Admin |
| `PATCH` | `/api/v1/categories/:id` | Auth; authorized staff |

## Staff

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants/:restaurantId/staff` | Auth; restaurant Admin or Manager |
| `POST` | `/api/v1/restaurants/:restaurantId/staff` | Auth; restaurant Admin or Manager |
| `PATCH` | `/api/v1/restaurants/:restaurantId/staff/:membershipId` | Auth; restaurant Admin or Manager |
| `DELETE` | `/api/v1/restaurants/:restaurantId/staff/:membershipId` | Auth; restaurant Admin or Manager |

## Orders and kitchen

| Method | Endpoint | Access |
| --- | --- | --- |
| `POST` | `/api/v1/orders` | Auth; customer |
| `GET` | `/api/v1/orders/me` | Auth; customer |
| `GET` | `/api/v1/orders/:id` | Auth; order owner |
| `PATCH` | `/api/v1/orders/:id/status` | Auth; staff role permitted for requested transition |
| `GET` | `/api/v1/orders/branch/:branchId` | Auth; branch Admin or assigned Manager |
| `GET` | `/api/v1/orders/branch/:branchId/:orderId` | Auth; branch Admin or assigned Manager |
| `GET` | `/api/v1/orders/branch/:branchId/summary` | Auth; branch Admin or assigned Manager |
| `GET` | `/api/v1/orders/branch/:branchId/kitchen` | Auth; assigned cook, branch Manager, or restaurant Admin |
| `GET` | `/api/v1/orders/restaurant/:restaurantId/summary` | Auth; restaurant Admin |

## Payments

| Method | Endpoint | Access |
| --- | --- | --- |
| `POST` | `/api/v1/payments/orders/:orderId` | Auth; order owner |
| `GET` | `/api/v1/payments/branch/:branchId/pending-orders` | Auth; authorized branch staff |
| `GET` | `/api/v1/payments/branch/:branchId/orders` | Auth; authorized branch staff |
| `POST` | `/api/v1/payments/:paymentId/confirm` | Auth; authorized payment staff |
| `POST` | `/api/v1/payments/:paymentId/reject` | Auth; authorized payment staff |
| `POST` | `/api/v1/payments/:paymentId/refund` | Auth; authorized payment staff |

## Inventory and kitchen preparation

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/inventory/restaurants/:restaurantId/ingredients` | Auth; authorized restaurant staff |
| `POST` | `/api/v1/inventory/restaurants/:restaurantId/ingredients` | Auth; authorized restaurant staff |
| `PATCH` | `/api/v1/inventory/ingredients/:ingredientId` | Auth; authorized restaurant staff |
| `GET` | `/api/v1/inventory/restaurants/:restaurantId/recipes` | Auth; authorized restaurant staff |
| `POST` | `/api/v1/inventory/restaurants/:restaurantId/recipes` | Auth; authorized restaurant staff |
| `PATCH` | `/api/v1/inventory/recipes/:recipeId` | Auth; authorized restaurant staff |
| `DELETE` | `/api/v1/inventory/recipes/:recipeId` | Auth; authorized restaurant staff |
| `GET` | `/api/v1/inventory/branches/:branchId` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId` | Auth; assigned branch Manager |
| `PATCH` | `/api/v1/inventory/branches/:branchId/:inventoryId/threshold` | Auth; assigned branch Manager |
| `POST` | `/api/v1/inventory/branches/:branchId/:inventoryId/movements` | Auth; assigned branch Manager |
| `GET` | `/api/v1/inventory/branches/:branchId/transactions` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId/orders/:orderId/items/:orderItemId/start-cooking` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId/consumption-batches` | Auth; assigned branch Manager |

## Realtime Socket.IO events

Socket.IO connects to the server root (`http://localhost:5000`) with a Firebase ID token in the handshake auth payload. Authenticated clients can request these room actions:

| Event | Payload | Access |
| --- | --- | --- |
| `branch:join` | `{ branchId, restaurantId? }` | Active staff membership for that branch |
| `branch:leave` | `{ branchId }` | Authenticated connection |
| `order:join` | `{ orderId }` | Customer who owns the order |
| `order:leave` | `{ orderId }` | Authenticated connection |

Server events: `order:new` is emitted to the branch room when payment confirmation accepts an order. `order:status_updated` is emitted to the branch room and that order's room when its status changes.
