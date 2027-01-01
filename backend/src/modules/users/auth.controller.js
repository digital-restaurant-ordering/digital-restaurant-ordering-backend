import { issueToken, loginAccount, registerAccount } from "./password-auth.js";

export async function register(req, res, next) {
    try {
        const user = await registerAccount(req.body || {});
        return res.status(201).json({ success: true, message: "Account created.", token: issueToken(user), user });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        return next(error);
    }
}

export async function login(req, res, next) {
    try {
        const user = await loginAccount(req.body || {});
        return res.status(200).json({ success: true, message: "Signed in.", token: issueToken(user), user });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        return next(error);
    }
}
