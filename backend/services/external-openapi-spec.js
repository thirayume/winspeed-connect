'use strict';

function buildExternalOrdersOpenApiSpec() {
  const rateLimitHeaders = {
    'RateLimit-Limit': {
      description: 'Per-minute request limit assigned to this API key',
      schema: { type: 'integer', example: 60 },
    },
    'RateLimit-Remaining': {
      description: 'Remaining requests in the current 1-minute window',
      schema: { type: 'integer', example: 59 },
    },
    'RateLimit-Reset': {
      description: 'Seconds until the current 1-minute window resets',
      schema: { type: 'integer', example: 42 },
    },
    'X-Daily-Quota-Limit': {
      description: 'Daily request quota assigned to this API key',
      schema: { type: 'integer', example: 5000 },
    },
    'X-Daily-Quota-Remaining': {
      description: 'Remaining requests in the current UTC day',
      schema: { type: 'integer', example: 4999 },
    },
  };

  const listQueryParameters = [
    {
      name: 'docuDateFrom',
      in: 'query',
      required: false,
      description: 'Filter start date (YYYY-MM-DD, inclusive). Defaults to 30 days ago if omitted without docuNo.',
      schema: { type: 'string', format: 'date', example: '2026-11-01' },
    },
    {
      name: 'docuDateTo',
      in: 'query',
      required: false,
      description: 'Filter end date (YYYY-MM-DD, inclusive). Date span cannot exceed key maxDateRangeDays (default 90).',
      schema: { type: 'string', format: 'date', example: '2026-11-30' },
    },
    {
      name: 'docuNo',
      in: 'query',
      required: false,
      description: 'Document number prefix filter (e.g. SO6911-).',
      schema: { type: 'string', maxLength: 60, example: 'SO6911-' },
    },
    {
      name: 'custId',
      in: 'query',
      required: false,
      description: 'Exact WinSpeed customer numeric ID (CustID).',
      schema: { type: 'integer', minimum: 1 },
    },
    {
      name: 'custCode',
      in: 'query',
      required: false,
      description: 'Exact customer code (CustCode).',
      schema: { type: 'string', maxLength: 50 },
    },
    {
      name: 'truckPlate',
      in: 'query',
      required: false,
      description: 'Partial match on truck license plate (TransRegistration).',
      schema: { type: 'string', maxLength: 50 },
    },
    {
      name: 'status',
      in: 'query',
      required: false,
      description: 'Order status filter. CANCELLED requires scope orders:cancelled:read.',
      schema: { type: 'string', enum: ['ACTIVE', 'APPROVED', 'PENDING', 'CANCELLED'] },
    },
    {
      name: 'refSoId',
      in: 'query',
      required: false,
      description: 'Find sales orders (104) linked to a booking SOID (103) via SODT.RefSOID.',
      schema: { type: 'integer', minimum: 1 },
    },
    {
      name: 'includeLines',
      in: 'query',
      required: false,
      description: 'Include line items array. Requires orders:lines:read scope and caps limit at 25.',
      schema: { type: 'boolean', default: false },
    },
    {
      name: 'page',
      in: 'query',
      required: false,
      description: '1-based page number.',
      schema: { type: 'integer', minimum: 1, default: 1 },
    },
    {
      name: 'limit',
      in: 'query',
      required: false,
      description: 'Page size (default 20, max 100 or key maxPageSize; max 25 when includeLines=true).',
      schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    },
    {
      name: 'sort',
      in: 'query',
      required: false,
      description: 'Sort order.',
      schema: {
        type: 'string',
        enum: ['docuDate:desc', 'docuDate:asc', 'soId:desc', 'soId:asc', 'docuNo:asc', 'docuNo:desc'],
        default: 'docuDate:desc',
      },
    },
  ];

  const commonErrorResponses = {
    400: { $ref: '#/components/responses/BadRequest' },
    401: { $ref: '#/components/responses/Unauthorized' },
    403: { $ref: '#/components/responses/Forbidden' },
    405: { $ref: '#/components/responses/MethodNotAllowed' },
    429: { $ref: '#/components/responses/TooManyRequests' },
  };

  return {
    openapi: '3.0.3',
    info: {
      title: 'WorldFert Sale-App External Orders API',
      version: '1.0.0',
      description:
        'Read-only (GET) integration API for querying WinSpeed Booking Orders (DocuType 103) and Sales Orders (DocuType 104). ' +
        'Protected by per-key API authentication, endpoint allowlists, granular data scopes, IP allowlists, and 3-tier rate limiting.',
    },
    servers: [
      {
        url: 'https://wfuat.duckdns.org',
        description: 'UAT Environment (Public HTTPS — Testing & Integration)',
      },
      {
        url: 'https://172.16.30.169:8444',
        description: 'UAT Environment (Internal LAN HTTPS)',
      },
      {
        url: 'https://worldfert.duckdns.org',
        description: 'Production Environment (Disabled until Go-Live approval)',
      },
    ],
    security: [{ ApiKeyAuth: [] }],
    tags: [
      { name: 'Key Profile', description: 'Inspect current API key permissions and quotas' },
      { name: 'Orders', description: 'Query booking orders (103) and sales orders (104)' },
    ],
    paths: {
      '/api/v1/external/me': {
        get: {
          tags: ['Key Profile'],
          operationId: 'getExternalKeyProfile',
          summary: 'Inspect current API key status, allowed endpoints, scopes, and quotas',
          description: 'Requires endpoint permission `me.read`.',
          responses: {
            200: {
              description: 'Active key profile',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/KeyProfile' },
                },
              },
            },
            ...commonErrorResponses,
          },
        },
      },
      '/api/v1/external/orders': {
        get: {
          tags: ['Orders'],
          operationId: 'listExternalOrders',
          summary: 'List bookings (103) and/or sales orders (104) with filters',
          description:
            'Requires endpoint `orders.list` and at least one of scopes `orders:103:read` or `orders:104:read`. ' +
            'When `docuType` is omitted, results are filtered to the document types granted to the key.',
          parameters: [
            {
              name: 'docuType',
              in: 'query',
              required: false,
              description: 'Filter by document type: 103 (Booking), 104 (Sales Order), or 103,104.',
              schema: { type: 'string', example: '103,104' },
            },
            ...listQueryParameters,
          ],
          responses: {
            200: {
              description: 'Paginated list of order headers (and optional lines)',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderListResponse' },
                },
              },
            },
            ...commonErrorResponses,
          },
        },
      },
      '/api/v1/external/bookings': {
        get: {
          tags: ['Orders'],
          operationId: 'listExternalBookings',
          summary: 'List booking orders (DocuType 103)',
          description: 'Requires endpoint `bookings.list` and scope `orders:103:read`.',
          parameters: listQueryParameters,
          responses: {
            200: {
              description: 'Paginated list of booking orders (103)',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderListResponse' },
                },
              },
            },
            ...commonErrorResponses,
          },
        },
      },
      '/api/v1/external/sales-orders': {
        get: {
          tags: ['Orders'],
          operationId: 'listExternalSalesOrders',
          summary: 'List sales orders (DocuType 104)',
          description: 'Requires endpoint `sales_orders.list` and scope `orders:104:read`.',
          parameters: listQueryParameters,
          responses: {
            200: {
              description: 'Paginated list of sales orders (104)',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderListResponse' },
                },
              },
            },
            ...commonErrorResponses,
          },
        },
      },
      '/api/v1/external/orders/by-docuno/{docuNo}': {
        get: {
          tags: ['Orders'],
          operationId: 'getExternalOrderByDocuNo',
          summary: 'Get a single booking (103) or sales order (104) by exact DocuNo',
          description:
            'Requires endpoint `orders.by_docuno` and matching document scope (`orders:103:read` or `orders:104:read`). ' +
            'Line items are included when scope `orders:lines:read` is granted.',
          parameters: [
            {
              name: 'docuNo',
              in: 'path',
              required: true,
              description: 'Exact WinSpeed document number (DocuNo).',
              schema: { type: 'string', maxLength: 60, example: 'SO6911-00123' },
            },
            {
              name: 'docuType',
              in: 'query',
              required: false,
              description: 'Disambiguate document type (103 or 104) if needed.',
              schema: { type: 'string', enum: ['103', '104'] },
            },
          ],
          responses: {
            200: {
              description: 'Single order document',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderDetailResponse' },
                },
              },
            },
            ...commonErrorResponses,
            404: { $ref: '#/components/responses/NotFound' },
          },
        },
      },
      '/api/v1/external/orders/{soid}': {
        get: {
          tags: ['Orders'],
          operationId: 'getExternalOrderBySoid',
          summary: 'Get a single booking (103) or sales order (104) by WinSpeed SOID',
          description:
            'Requires endpoint `orders.detail` and matching document scope (`orders:103:read` or `orders:104:read`). ' +
            'Line items are included when scope `orders:lines:read` is granted.',
          parameters: [
            {
              name: 'soid',
              in: 'path',
              required: true,
              description: 'Numeric WinSpeed SOID primary key.',
              schema: { type: 'integer', minimum: 1, example: 123456 },
            },
          ],
          responses: {
            200: {
              description: 'Single order document',
              headers: rateLimitHeaders,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderDetailResponse' },
                },
              },
            },
            ...commonErrorResponses,
            404: { $ref: '#/components/responses/NotFound' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'API key issued by WorldFert Admin (format: wf_uat_... or wf_live_...). Never pass in query string.',
        },
      },
      responses: {
        BadRequest: {
          description: 'Invalid query parameter, date range, or pagination limit',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'DATE_RANGE_EXCEEDED', message: 'Date range cannot exceed 90 days' },
            },
          },
        },
        Unauthorized: {
          description: 'Missing, invalid, disabled, expired, or revoked API key',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'API_KEY_INVALID', message: 'Invalid API key' },
            },
          },
        },
        Forbidden: {
          description: 'Endpoint not allowed, insufficient scope, or IP not in allowlist',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'ENDPOINT_NOT_ALLOWED', message: 'API key is not permitted to access endpoint "sales_orders.list"' },
            },
          },
        },
        NotFound: {
          description: 'Document not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'ORDER_NOT_FOUND', message: 'Order document not found' },
            },
          },
        },
        MethodNotAllowed: {
          description: 'Non-GET HTTP method rejected (API is strictly read-only)',
          headers: {
            Allow: { schema: { type: 'string', example: 'GET' } },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'METHOD_NOT_ALLOWED', message: 'External API is read-only (GET only)' },
            },
          },
        },
        TooManyRequests: {
          description: 'Per-minute rate limit, daily quota, or concurrency cap exceeded',
          headers: {
            'Retry-After': { schema: { type: 'integer', example: 30 } },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: { code: 'RATE_LIMIT_EXCEEDED', message: 'Per-minute rate limit exceeded', retryAfterSeconds: 30 },
            },
          },
        },
      },
      schemas: {
        KeyProfile: {
          type: 'object',
          properties: {
            clientName: { type: 'string', example: 'Partner ERP Integration' },
            keyPrefix: { type: 'string', example: 'wf_uat_a1b2c3d4' },
            boundDatabase: { type: 'string', example: 'dbwins_worldfert9_uat' },
            allowedEndpoints: { type: 'array', items: { type: 'string' } },
            scopes: { type: 'array', items: { type: 'string' } },
            limits: {
              type: 'object',
              properties: {
                rateLimitPerMin: { type: 'integer', example: 60 },
                dailyQuota: { type: 'integer', example: 5000 },
                maxConcurrency: { type: 'integer', example: 3 },
                maxPageSize: { type: 'integer', example: 100 },
                maxDateRangeDays: { type: 'integer', example: 90 },
                minDocuDate: { type: 'string', format: 'date', nullable: true },
              },
            },
            expiresAt: { type: 'string', format: 'date-time', nullable: true },
            apiVersion: { type: 'string', example: 'v1' },
          },
        },
        OrderLine: {
          type: 'object',
          properties: {
            lineNo: { type: 'integer', example: 1 },
            goodId: { type: 'integer', nullable: true, example: 205 },
            goodCode: { type: 'string', nullable: true, example: '15-15-15' },
            goodName: { type: 'string', nullable: true, example: 'ปุ๋ยสูตร 15-15-15 (50 กก.)' },
            qtyTon: { type: 'number', format: 'double', example: 15.0 },
            qtyBag: { type: 'number', format: 'double', example: 300 },
            isFree: { type: 'boolean', example: false },
            pricePerTon: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read', example: 14000.0 },
            lineAmount: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read', example: 210000.0 },
          },
        },
        OrderHeader: {
          type: 'object',
          properties: {
            soId: { type: 'integer', example: 123456 },
            docuType: { type: 'integer', enum: [103, 104], example: 103 },
            docuTypeName: { type: 'string', enum: ['BOOKING', 'SALES_ORDER'], example: 'BOOKING' },
            docuNo: { type: 'string', nullable: true, example: 'SO6911-00123' },
            wfRef: { type: 'string', nullable: true, example: 'WF6911-0045' },
            docuDate: { type: 'string', format: 'date', example: '2026-11-30' },
            docuStatus: { type: 'string', example: 'N' },
            appvFlag: { type: 'string', nullable: true, example: 'Y' },
            appvDocuNo: { type: 'string', nullable: true, example: 'AI6911-00088' },
            custId: { type: 'integer', nullable: true, example: 1045 },
            custCode: { type: 'string', nullable: true, example: 'C-0012' },
            custName: { type: 'string', nullable: true, example: 'บริษัท ตัวอย่าง จำกัด' },
            truckPlate: { type: 'string', nullable: true, example: '70-1234' },
            deliveryDate: { type: 'string', format: 'date', nullable: true, example: '2026-12-02' },
            refSoId: { type: 'integer', nullable: true, description: 'Linked booking SOID (for DocuType 104)', example: 123400 },
            refNo: { type: 'string', nullable: true },
            totalQtyTon: { type: 'number', format: 'double', example: 15.0 },
            totalQtyBag: { type: 'number', format: 'double', example: 300 },
            remark: { type: 'string', nullable: true },
            sumGoodAmount: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read' },
            billAfterDiscountAmount: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read' },
            vatAmount: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read' },
            netAmount: { type: 'number', format: 'double', description: 'Present only with scope orders:amounts:read' },
            lines: {
              type: 'array',
              description: 'Present when orders:lines:read is granted (and includeLines=true on list endpoints)',
              items: { $ref: '#/components/schemas/OrderLine' },
            },
          },
        },
        Pagination: {
          type: 'object',
          properties: {
            page: { type: 'integer', example: 1 },
            limit: { type: 'integer', example: 20 },
            total: { type: 'integer', example: 142 },
            totalPages: { type: 'integer', example: 8 },
          },
        },
        OrderListResponse: {
          type: 'object',
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/OrderHeader' } },
            pagination: { $ref: '#/components/schemas/Pagination' },
            meta: {
              type: 'object',
              properties: {
                database: { type: 'string', example: 'dbwins_worldfert9_uat' },
                apiVersion: { type: 'string', example: 'v1' },
                docuType: { type: 'integer', nullable: true },
              },
            },
          },
        },
        OrderDetailResponse: {
          type: 'object',
          properties: {
            data: { $ref: '#/components/schemas/OrderHeader' },
            meta: {
              type: 'object',
              properties: {
                database: { type: 'string', example: 'dbwins_worldfert9_uat' },
                apiVersion: { type: 'string', example: 'v1' },
              },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            retryAfterSeconds: { type: 'integer', nullable: true },
          },
        },
      },
    },
  };
}

function formatYamlScalar(val) {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const str = String(val);
  if (
    str === '' ||
    /[:#{}[\],&*!|>'"%@`\n\r]/.test(str) ||
    /^(true|false|null|yes|no|on|off|\d+(?:\.\d+)?)$/i.test(str) ||
    str.trim() !== str
  ) {
    return JSON.stringify(str);
  }
  return str;
}

function toYaml(value, indent = 0) {
  const pad = '  '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value
      .map(item => {
        if (item !== null && typeof item === 'object') {
          const inner = toYaml(item, indent + 1);
          if (Array.isArray(item) && item.length === 0) return `${pad}- []`;
          if (!Array.isArray(item) && Object.keys(item).length === 0) return `${pad}- {}`;
          const lines = inner.split('\n');
          return `${pad}- ${lines[0].trimStart()}${lines.length > 1 ? '\n' + lines.slice(1).join('\n') : ''}`;
        }
        return `${pad}- ${formatYamlScalar(item)}`;
      })
      .join('\n');
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    return entries
      .map(([k, v]) => {
        const keyStr = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
        if (v !== null && typeof v === 'object') {
          if (Array.isArray(v) && v.length === 0) return `${pad}${keyStr}: []`;
          if (!Array.isArray(v) && Object.keys(v).length === 0) return `${pad}${keyStr}: {}`;
          return `${pad}${keyStr}:\n${toYaml(v, indent + 1)}`;
        }
        return `${pad}${keyStr}: ${formatYamlScalar(v)}`;
      })
      .join('\n');
  }
  return `${pad}${formatYamlScalar(value)}`;
}

function renderExternalOrdersOpenApiYaml() {
  return `${toYaml(buildExternalOrdersOpenApiSpec())}\n`;
}

module.exports = {
  buildExternalOrdersOpenApiSpec,
  renderExternalOrdersOpenApiYaml,
};
