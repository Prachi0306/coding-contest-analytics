const Joi = require('joi');
const { email, username, password, handles } = require('./common.validation');


const register = Joi.object({
  email: email.required().label('email'),
  username: username.required().label('username'),
  password: password.required().label('password'),
  confirmPassword: Joi.string()
    .valid(Joi.ref('password'))
    .required()
    .messages({ 'any.only': 'Passwords do not match' })
    .label('confirmPassword'),
  handles: handles.optional().default({}),
  platformHandles: handles.optional(),
});


const login = Joi.object({
  email: email.label('email'),
  username: username.label('username'),
  password: Joi.string().required().label('password'),
})
  .or('email', 'username')
  .messages({
    'object.missing': 'Either email or username is required',
  });


const changePassword = Joi.object({
  currentPassword: Joi.string().required().label('currentPassword'),
  newPassword: password.required().label('newPassword'),
  confirmNewPassword: Joi.string()
    .valid(Joi.ref('newPassword'))
    .required()
    .messages({ 'any.only': 'Passwords do not match' })
    .label('confirmNewPassword'),
})
  .custom((value, helpers) => {
    if (value.currentPassword === value.newPassword) {
      return helpers.error('any.invalid', {
        message: 'New password must be different from current password',
      });
    }
    return value;
  });

const verifyEmail = Joi.object({
  email: email.required().label('email'),
  token: Joi.string().trim().min(1).max(256).required().label('token'),
});

const resendVerification = Joi.object({
  email: email.required().label('email'),
});

const forgotPassword = Joi.object({
  email: email.required().label('email'),
});

const resetPassword = Joi.object({
  email: email.optional().label('email'),
  token: Joi.string().trim().min(1).max(256).required().label('token'),
  newPassword: password.required().label('newPassword'),
  confirmNewPassword: Joi.string()
    .valid(Joi.ref('newPassword'))
    .required()
    .messages({ 'any.only': 'Passwords do not match' })
    .label('confirmNewPassword'),
});

const updateUsername = Joi.object({
  username: username.required().label('username'),
});

const updateAvatar = Joi.object({
  avatar: Joi.string().trim().min(1).max(7500000).required().label('avatar'),
});

module.exports = {
  register,
  login,
  changePassword,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  updateUsername,
  updateAvatar,
};
