import { describe, it, expect } from 'vitest';
import { compatibleAddressProblem, type AddressLookup } from '../compatible-address.js';

const resolvesTo = (...addresses: string[]): AddressLookup => async () => addresses;
const unresolvable: AddressLookup = async () => { throw new Error('ENOTFOUND'); };

describe('compatible endpoint addresses', () => {
  it('accepts a public https address', async () => {
    expect(await compatibleAddressProblem('https://api.example.com/v1', false, resolvesTo('203.0.113.10'))).toBeNull();
  });

  it('refuses http for a public endpoint', async () => {
    expect(await compatibleAddressProblem('http://api.example.com/v1', false, resolvesTo('203.0.113.10'))).toMatch(/https/);
  });

  it('refuses a host that resolves to a private address unless marked local', async () => {
    expect(await compatibleAddressProblem('https://llm.example.com/v1', false, resolvesTo('10.0.0.5'))).toMatch(/private network/);
  });

  it('allows a private address and http for a local endpoint', async () => {
    expect(await compatibleAddressProblem('http://192.168.1.20:8000/v1', true)).toBeNull();
  });

  it('refuses the cloud metadata address even for a local endpoint', async () => {
    expect(await compatibleAddressProblem('http://169.254.169.254/latest', true)).toMatch(/not allowed/);
  });

  it('refuses a host name that resolves to the metadata address', async () => {
    expect(await compatibleAddressProblem('https://sneaky.example.com', true, resolvesTo('169.254.169.254'))).toMatch(/not allowed/);
  });

  it('refuses an IPv4-mapped IPv6 metadata address', async () => {
    expect(await compatibleAddressProblem('http://[::ffff:169.254.169.254]/', true)).toMatch(/not allowed/);
  });

  it('refuses the AWS IPv6 metadata address even for a local endpoint', async () => {
    expect(await compatibleAddressProblem('http://[fd00:ec2::254]/', true)).toMatch(/not allowed/);
  });

  it('refuses metadata host names', async () => {
    expect(await compatibleAddressProblem('http://metadata.google.internal/', true, resolvesTo('203.0.113.10'))).toMatch(/not allowed/);
  });

  it('refuses when any resolved address is private', async () => {
    expect(await compatibleAddressProblem('https://mixed.example.com', false, resolvesTo('203.0.113.10', '127.0.0.1'))).toMatch(/private network/);
  });

  it('reports a host that cannot be resolved', async () => {
    expect(await compatibleAddressProblem('https://nope.invalid', false, unresolvable)).toMatch(/Could not find/);
  });

  it('refuses credentials, query strings and non-http schemes', async () => {
    const results = await Promise.all([
      compatibleAddressProblem('https://user:pw@api.example.com', false, resolvesTo('203.0.113.10')),
      compatibleAddressProblem('https://api.example.com/v1?x=1', false, resolvesTo('203.0.113.10')),
      compatibleAddressProblem('ftp://api.example.com', false, resolvesTo('203.0.113.10')),
      compatibleAddressProblem('not a url', false),
    ]);
    expect(results.every(r => typeof r === 'string')).toBe(true);
  });
});
