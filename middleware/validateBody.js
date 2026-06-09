const Joi = require('joi');

function validate(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, { abortEarly: false, stripUnknown: true });
    if (error) {
      const errors = error.details.map(d => ({ field: d.path.join('.'), message: d.message }));
      return res.status(400).json({ error: 'Validation failed', errors });
    }
    req.body = value;
    next();
  };
}

// --- Validation schemas ---

const loginSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(1).required(),
});

const caseSubmissionSchema = Joi.object({
  // Client details
  client_name: Joi.string().min(2).max(100).required(),
  client_dob: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  client_address_line1: Joi.string().min(5).required(),
  client_address_line2: Joi.string().allow('').optional(),
  client_town: Joi.string().min(2).required(),
  client_county: Joi.string().allow('').optional(),
  client_postcode: Joi.string().pattern(/^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i).required(),
  client_phone: Joi.string().pattern(/^(\+44|0)\d{9,10}$/).required(),
  client_email: Joi.string().email().required(),
  client_ni: Joi.string().pattern(/^[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]$/i).required(),
  client_preferred_contact: Joi.string().valid('phone', 'email', 'text', 'post').required(),
  vulnerability_notes: Joi.string().max(500).allow('').optional(),
  id_script_agreed: Joi.boolean().valid(true).required(),

  // Property details
  landlord_name: Joi.string().min(3).required(),
  property_type: Joi.string().valid('house', 'flat', 'maisonette', 'bungalow', 'other').required(),
  bedrooms: Joi.string().valid('studio', '1', '2', '3', '4', '5+').required(),
  floor_level: Joi.string().allow('').optional(),
  tenancy_start: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  current_tenant: Joi.boolean().valid(true).required(),
  rent_arrears: Joi.boolean().required(),
  rent_arrears_notes: Joi.string().allow('').optional(),
  previous_complaints: Joi.boolean().required(),
  first_complaint_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).when('previous_complaints', { is: true, then: Joi.required() }).optional(),
  landlord_inspected: Joi.string().valid('yes', 'no', 'unknown').required(),
  landlord_inspection_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).when('landlord_inspected', { is: 'yes', then: Joi.required() }).optional(),

  // Disrepair (array of room objects)
  disrepair_rooms: Joi.array().items(Joi.object({
    room: Joi.string().required(),
    categories: Joi.array().items(Joi.string()).min(1).required(),
    notes: Joi.string().allow('').optional(),
  })).min(1).required(),
});

const userCreateSchema = Joi.object({
  full_name: Joi.string().min(2).max(100).required(),
  email: Joi.string().email().required(),
  username: Joi.string().min(3).max(50).required(),
  password: Joi.string().min(12)
    .pattern(/^(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d])/)
    .required()
    .messages({
      'string.pattern.base': 'Password must include at least one uppercase letter, one number, and one special character',
    }),
  role: Joi.string().valid('introducer', 'handler', 'senior_handler', 'admin').required(),
  introducer_id: Joi.number().integer().optional(),
});

const firmCreateSchema = Joi.object({
  firm_name: Joi.string().min(2).required(),
  contact_name: Joi.string().allow('').optional(),
  contact_email: Joi.string().email().required(),
  dispatch_mode: Joi.string().valid('secure_link', 'api_push').required(),
  api_endpoint: Joi.string().uri().when('dispatch_mode', { is: 'api_push', then: Joi.required() }).optional(),
  api_key: Joi.string().when('dispatch_mode', { is: 'api_push', then: Joi.required() }).optional(),
  auto_assign_london: Joi.boolean().default(false),
  link_expiry_days: Joi.number().integer().min(1).max(90).default(7),
  active: Joi.boolean().default(true),
});

module.exports = {
  validate,
  loginSchema,
  caseSubmissionSchema,
  userCreateSchema,
  firmCreateSchema,
};
