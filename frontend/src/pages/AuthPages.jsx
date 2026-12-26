// Login and register pages (React Hook Form + Zod).
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { ErrorText, Field, buttonClass, inputClass } from '../components/ui.jsx';

const credentials = {
  email: z.string().email('Enter a valid email'),
  password: z.string().min(8, 'At least 8 characters').max(72),
};
const loginSchema = z.object(credentials);
const registerSchema = z.object({
  merchantName: z.string().trim().min(1, 'Required').max(100),
  ...credentials,
});

/** What each field autofills as. @param {string} name @param {string} type */
const autoCompleteFor = (name, type) => {
  if (type === 'password') return 'current-password';
  return name === 'email' ? 'email' : 'organization';
};

/** @param {{ spec: { name: string, label: string, type: string }, register: any, error: string | undefined }} props */
function AuthField({ spec, register, error }) {
  const { name, label, type } = spec;
  return (
    <Field label={label} error={error}>
      {(p) => (
        <input
          {...p}
          type={type}
          autoComplete={autoCompleteFor(name, type)}
          className={`${inputClass} w-full`}
          {...register(name)}
        />
      )}
    </Field>
  );
}

/**
 * @param
 * {{ title: string, schema: import('zod').ZodType<any>, fields: [string, string, string][], onSubmit: (v: any) => Promise<unknown>,
 *     footer?: import('react').ReactNode }}
 * props
 */
function AuthForm({ title, schema, fields, onSubmit, footer }) {
  const navigate = useNavigate();
  const from = useLocation().state?.from;
  const { register, handleSubmit, formState } = useForm({ resolver: zodResolver(schema) });
  const m = useMutation({
    mutationFn: onSubmit,
    onSuccess: () =>
      navigate(from?.pathname ? `${from.pathname}${from.search ?? ''}` : '/payments'),
  });
  return (
    <main className="mx-auto mt-8 max-w-sm rounded bg-surface p-6 shadow sm:mt-24">
      <h1 className="mb-4 text-xl font-semibold">{title}</h1>
      <form onSubmit={handleSubmit((v) => m.mutate(v))} className="space-y-3">
        {fields.map(([name, label, type]) => (
          <AuthField
            key={name}
            spec={{ name, label, type }}
            register={register}
            error={/** @type {string | undefined} */ (formState.errors[name]?.message)}
          />
        ))}
        <button className={`${buttonClass} w-full`} disabled={m.isPending}>
          {title}
        </button>
        <ErrorText error={m.error} />
      </form>
      <p className="mt-4 text-sm">{footer}</p>
    </main>
  );
}

export function LoginPage() {
  const { login } = useAuth();
  return (
    <AuthForm
      title="Sign in"
      schema={loginSchema}
      fields={[
        ['email', 'Email', 'email'],
        ['password', 'Password', 'password'],
      ]}
      onSubmit={login}
      footer={
        <>
          No account?{' '}
          <Link className="underline" to="/register">
            Register
          </Link>
          {' · '}
          <Link className="underline" to="/forgot-password">
            Forgot password?
          </Link>
        </>
      }
    />
  );
}

export function RegisterPage() {
  const { register: signUp } = useAuth();
  return (
    <AuthForm
      title="Create account"
      schema={registerSchema}
      fields={[
        ['merchantName', 'Business name', 'text'],
        ['email', 'Email', 'email'],
        ['password', 'Password', 'password'],
      ]}
      onSubmit={signUp}
      footer={
        <>
          Have an account?{' '}
          <Link className="underline" to="/login">
            Sign in
          </Link>
        </>
      }
    />
  );
}
