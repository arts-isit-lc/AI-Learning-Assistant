const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const { CognitoJwtVerifier } = require("aws-jwt-verify");

// Create a Secrets Manager client
const secretsManager = new SecretsManagerClient();

let { SM_COGNITO_CREDENTIALS } = process.env;

// Build a new response for every call. This used to be one module-level
// object reused by every warm invocation, so each call pushed another
// statement onto the same policy and it grew without bound.
function allowResponse(payload, methodArn) {
    const parts = methodArn.split('/');
    const resource = parts.slice(0, 2).join('/') + '*';
    return {
        principalId: payload.sub,
        policyDocument: {
            Version: "2012-10-17",
            Statement: [
                { Action: "execute-api:Invoke", Effect: "Allow", Resource: resource },
            ],
        },
        // Emails are compared in lower case everywhere (security review L9): the
        // token keeps whatever case the user typed at sign-up.
        context: { userId: payload.sub, email: String(payload.email || "").trim().toLowerCase() },
    };
}

// Create the verifier outside the Lambda handler (= during cold start),
// so the cache can be reused for subsequent invocations. Then, only during the
// first invocation, will the verifier actually need to fetch the JWKS.
let jwtVerifier;

async function initializeConnection() {
    try {
        // Retrieve the secret from AWS Secrets Manager
        const getSecretValueCommand = new GetSecretValueCommand({ SecretId: SM_COGNITO_CREDENTIALS });
        const secretResponse = await secretsManager.send(getSecretValueCommand);

        const credentials = JSON.parse(secretResponse.SecretString);

        jwtVerifier = CognitoJwtVerifier.create({
            userPoolId: credentials.VITE_COGNITO_USER_POOL_ID,
            tokenUse: "id",
            groups: ['student', 'instructor', 'admin'],
            clientId: credentials.VITE_COGNITO_USER_POOL_CLIENT_ID,
        });
    } catch (error) {
        console.error("Error initializing JWT verifier:", error);
        throw new Error("Failed to initialize JWT verifier");
    }
}

exports.handler = async (event) => {
    // Never log the event: authorizationToken is the caller's bearer token.

    if (!jwtVerifier) {
        await initializeConnection();
    }

    const accessToken = event.authorizationToken.toString();
    let payload;

    try {
        // If the token is not valid, an error is thrown:
        payload = await jwtVerifier.verify(accessToken);
        // Every API identifies the caller by the email claim, so only accept
        // a verified address (an unverified one could be someone else's).
        if (payload.email_verified !== true) {
            throw new Error("Email address is not verified");
        }

        return allowResponse(payload, event.methodArn);
    } catch (error) {
        console.error("Authorization error:", error);
        // API Gateway wants this *exact* error message, otherwise it returns 500 instead of 401:
        throw new Error("Unauthorized");
    }
};
